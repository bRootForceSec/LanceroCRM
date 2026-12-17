import type { DB } from '../db/connection.js';
import { LEAD_NAME, CURRENT_OUTCOME, CURRENT_NOTE } from '../db/sql.js';
import { uuidv7, nowIso } from '../ids.js';
import { rebuildLeadState } from './leadState.js';
import { DomainError } from '../core/errors.js';
import { outcomeDef } from '../../shared/outcomes.js';
import { audit } from '../core/audit.js';
import { groupWhere, searchWhere } from './groupFilter.js';
import { callObjections, recordObjections, type ObjectionInput } from './objections.js';
import { appointmentTimeOfCall, cancelAppointmentsOfCall, recordAppointmentTime } from './appointments.js';
import { currentOpenerVersion } from './scripts.js';
import { loadOutcomeOverrides } from '../db/outcomeCodes.js';
import { attachDials, detachDials } from './phone.js';
import { buttonById, loadButtons, pressButtonTags, retagChangedOutcome, saveAskedFields, undoButtonTags } from './buttons.js';

export interface ManualCallInput {
  lead_id: string;
  idempotency_key: string;
  from_number_id?: string | null;
  to_e164?: string | null;
  /** When the call happened; defaults to now. */
  occurred_at?: string | null;
  talk_seconds?: number | null;
  /** Dials made for this one attempt (default 1). */
  dial_count?: number | null;
  /** Seconds the lead was on screen before you saved (Calling page). */
  lead_seconds?: number | null;
  /** When you pressed Dial on the Calling page, if you did. Kept with the save time, to match a recording to its call later. */
  dialed_at?: string | null;
  outcome_code: string;
  /** The button pressed (Automation → Calling screen). It must save this outcome; its tags go on the lead with the call. */
  button_id?: string | null;
  /** The values of your fields the button asked for (field id → value). */
  fields?: Record<string, string | null> | null;
  callback_due_at?: string | null;
  /** The callback is for a day, any time that day; callback_due_at is the start of that day. */
  callback_any_time?: boolean | null;
  /** They asked not to be called again: the lead goes to the dead pile. */
  do_not_call?: boolean | null;
  /** You left a voicemail on this call. */
  left_voicemail?: boolean | null;
  note?: string | null;
  /** Appt set: when the appointment is, in your time ("2026-10-30" or "2026-10-30T14:00"). Optional; Unitrust confirms it. */
  appointment_for?: string | null;
  /** Appt set and run right away on this call ("Run it now"). Needs appointment_for (now). */
  on_the_spot?: boolean | null;
  /** Objections heard on the call (chips on the Calling screen). */
  objections?: ObjectionInput[] | null;
  /** The dials placed from the computer for this call (domain/phone.ts): their ring and talk time go on the call. */
  dial_ids?: string[] | null;
}

interface OutcomeRow {
  code: string;
  requires_callback_time: number;
  active: number;
}

function getOutcome(db: DB, code: string): OutcomeRow {
  const o = db.prepare('SELECT code, requires_callback_time, active FROM outcome_code WHERE code = ?').get(code) as
    | OutcomeRow
    | undefined;
  if (!o) throw new DomainError(`unknown outcome "${code}"`);
  if (!o.active) throw new DomainError(`outcome "${code}" is retired`);
  return o;
}

function checkIso(v: string | null | undefined, what: string): string | null {
  if (v === null || v === undefined || v === '') return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new DomainError(`${what} is not a valid date/time`);
  return new Date(t).toISOString();
}

/**
 * Records a call placed outside the app (e.g. on Sideline) together with its outcome.
 * Idempotent: the same idempotency_key returns the existing call instead of creating a second one.
 */
export function logManualCall(db: DB, input: ManualCallInput) {
  if (!input.idempotency_key || input.idempotency_key.length < 8) throw new DomainError('idempotency_key required');
  return db.transaction(() => {
    const existing = db.prepare('SELECT id FROM call WHERE idempotency_key = ?').get(input.idempotency_key) as
      | { id: string }
      | undefined;
    if (existing) return { call_id: existing.id, duplicate: true };

    const lead = db.prepare('SELECT id, phone_e164 FROM lead WHERE id = ?').get(input.lead_id) as
      | { id: string; phone_e164: string | null }
      | undefined;
    if (!lead) throw new DomainError('lead not found', 404);
    // Unless you dialed another of the lead's numbers, the call went to the number the lead is being called on.
    const active = db.prepare('SELECT active_phone_e164 FROM lead_state WHERE lead_id = ?').get(lead.id) as { active_phone_e164: string | null } | undefined;
    const to = input.to_e164 || active?.active_phone_e164 || lead.phone_e164;
    if (!to) throw new DomainError('lead has no valid phone number');
    const outcome = getOutcome(db, input.outcome_code);
    const button = input.button_id ? buttonById(db, input.button_id) : null;
    if (button && button.outcome !== outcome.code) throw new DomainError(`${button.label} saves a different outcome`);
    const callbackDue = checkIso(input.callback_due_at, 'callback time');
    if (outcome.requires_callback_time && !callbackDue) throw new DomainError('a callback needs a date and time');

    let fromE164: string | null = null;
    if (input.from_number_id) {
      const n = db.prepare('SELECT e164, status FROM caller_number WHERE id = ?').get(input.from_number_id) as
        | { e164: string; status: string }
        | undefined;
      if (!n) throw new DomainError('caller ID number not found');
      if (n.status === 'retired') throw new DomainError('that caller ID number is retired');
      fromE164 = n.e164;
    }
    const now = nowIso();
    const at = checkIso(input.occurred_at, 'call time') ?? now;
    if (at > now) throw new DomainError('call time is in the future');
    const talk = input.talk_seconds == null ? null : Math.max(0, Math.round(input.talk_seconds));
    // Calling from the computer, the dials are the real ones placed (dial_ids), whatever count was sent.
    const dials = input.dial_ids?.length ? input.dial_ids.length : input.dial_count == null ? 1 : Math.round(input.dial_count);
    if (!(dials >= 1)) throw new DomainError('dial count must be at least 1');
    const onLead = input.lead_seconds == null ? null : Math.max(0, Math.round(input.lead_seconds));
    // Logged as it happens (no occurred_at): started is when you pressed Dial, ended is when you saved.
    const live = !input.occurred_at;
    const dialed = live ? checkIso(input.dialed_at, 'dial time') : null;
    if (dialed && (dialed > now || Date.parse(now) - Date.parse(dialed) > 86_400_000)) throw new DomainError('dial time must be within the last day');
    const callId = uuidv7();
    // Logged live: note which opener was in Settings.
    const script = live ? currentOpenerVersion(db, now) : null;
    db.prepare(
      `INSERT INTO call (id, lead_id, direction, channel, from_number_id, from_e164, to_e164, requested_at, idempotency_key,
        initiation_result, state, state_confirmed_by, started_at, ended_at, talk_seconds, dial_count, lead_seconds, script_version_id, derived_at, left_voicemail)
       VALUES (?, ?, 'outbound', 'manual_log', ?, ?, ?, ?, ?, 'accepted', 'ended', 'manual', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(callId, lead.id, input.from_number_id ?? null, fromE164, to, at, input.idempotency_key, dialed ?? at, live ? now : null, talk, dials, onLead, script, now, input.left_voicemail ? 1 : 0);
    db.prepare(
      `INSERT INTO call_event (id, call_id, source, dedup_key, event_type_raw, event_type, occurred_at, received_at, payload_json)
       VALUES (?, ?, 'manual', ?, 'manual.logged', 'call.logged_manually', ?, ?, ?)`,
    ).run(uuidv7(), callId, `manual:${callId}`, at, now, JSON.stringify({ talk_seconds: talk, dial_count: dials, from_e164: fromE164, to_e164: to, dialed_at: dialed }));
    db.prepare(
      `INSERT INTO call_outcome (id, call_id, outcome_code, entered_at, callback_due_at, callback_any_time, note, do_not_call, button_id, button_label)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      uuidv7(), callId, outcome.code, now, callbackDue, callbackDue && input.callback_any_time ? 1 : 0, input.note?.trim() || null, input.do_not_call ? 1 : 0,
      button?.id ?? null, button?.label ?? null,
    );
    saveAskedFields(db, button, lead.id, input.fields ?? {}, now);
    // Saved without a button (an older screen, a test): the outcome's own button does what it does.
    const pressed = button ?? loadButtons(db).find((x) => x.id === outcome.code);
    if (pressed) pressButtonTags(db, pressed, lead.id, callId, now);
    if (input.note?.trim()) {
      db.prepare('INSERT INTO note (id, lead_id, call_id, body, created_at) VALUES (?,?,?,?,?)').run(
        uuidv7(), lead.id, callId, input.note.trim(), now,
      );
    }
    recordObjections(db, callId, input.objections ?? [], 'manual', now);
    attachDials(db, callId, lead.id, input.dial_ids ?? [], input.talk_seconds != null, now);
    if (input.appointment_for) {
      if (!outcomeDef(outcome.code)?.apptSet) throw new DomainError('only an appointment set takes an appointment time');
      recordAppointmentTime(db, lead.id, callId, input.from_number_id ?? null, input.appointment_for, now, !!input.on_the_spot);
    } else if (input.on_the_spot) {
      throw new DomainError('an on-the-spot appointment needs its time');
    }
    rebuildLeadState(db, [lead.id]);
    return { call_id: callId, duplicate: false };
  })();
}

/**
 * Undoes a logged call. The call, its events and outcomes stay in history marked as undone; it stops counting
 * toward the lead's state and your numbers.
 * Returns what was entered so the screen can put it back for you to fix.
 */
export function voidCall(db: DB, callId: string, reason?: string | null) {
  return db.transaction(() => {
    const call = db.prepare('SELECT * FROM call WHERE id = ?').get(callId) as any;
    if (!call) throw new DomainError('call not found', 404);
    if (call.voided_at) throw new DomainError('this call was already undone', 409);
    if (call.channel !== 'manual_log') throw new DomainError('only calls you logged can be undone');
    const now = nowIso();
    db.prepare('UPDATE call SET voided_at = ?, void_reason = ? WHERE id = ?').run(now, reason?.trim() || 'undone', callId);
    db.prepare(
      `INSERT INTO call_event (id, call_id, source, dedup_key, event_type_raw, event_type, occurred_at, received_at, payload_json)
       VALUES (?, ?, 'manual', ?, 'manual.voided', 'call.voided', ?, ?, ?)`,
    ).run(uuidv7(), callId, `void:${callId}`, now, now, JSON.stringify({ reason: reason ?? null }));
    const out = currentOutcome(db, callId);
    const dialIds = detachDials(db, callId);
    undoButtonTags(db, callId, now);
    const appointmentFor = appointmentTimeOfCall(db, callId);
    cancelAppointmentsOfCall(db, callId);
    const note = db.prepare(`SELECT n.body FROM note n WHERE n.call_id = ? AND ${CURRENT_NOTE} ORDER BY n.created_at LIMIT 1`).get(callId) as { body: string } | undefined;
    if (call.lead_id) rebuildLeadState(db, [call.lead_id]);
    return {
      lead_id: call.lead_id as string | null,
      outcome_code: out?.outcome_code ?? null,
      button_id: out?.button_id ?? null,
      callback_due_at: out?.callback_due_at ?? null,
      callback_any_time: !!out?.callback_any_time,
      do_not_call: !!out?.do_not_call,
      left_voicemail: call.left_voicemail === 1,
      dial_count: call.dial_count as number,
      talk_seconds: call.talk_seconds as number | null,
      lead_seconds: call.lead_seconds as number | null,
      dialed_at: call.ended_at && call.started_at !== call.requested_at ? (call.started_at as string) : null,
      from_number_id: call.from_number_id as string | null,
      note: note?.body ?? null,
      appointment_for: appointmentFor,
      objections: callObjections(db, callId),
      dial_ids: dialIds,
    };
  })();
}

/** Current outcome of a call: the latest outcome that nothing supersedes. */
export function currentOutcome(db: DB, callId: string) {
  return db
    .prepare(
      `SELECT * FROM call_outcome o WHERE o.call_id = ?
       AND ${CURRENT_OUTCOME}
       ORDER BY entered_at DESC LIMIT 1`,
    )
    .get(callId) as
      | { id: string; outcome_code: string; button_id: string | null; callback_due_at: string | null; callback_any_time: number; do_not_call: number }
      | undefined;
}

/**
 * Changes a call's outcome by adding a superseding record. The old outcome and all call events stay.
 * `expected_current_id` guards against two edits racing (e.g. double submit).
 */
export function changeOutcome(
  db: DB,
  callId: string,
  input: {
    outcome_code: string; expected_current_id: string | null; callback_due_at?: string | null; callback_any_time?: boolean | null;
    /** Left out: keeps the call's current "Do not call" tick. */
    do_not_call?: boolean | null;
    note?: string | null;
  },
) {
  return db.transaction(() => {
    const call = db.prepare('SELECT id, lead_id, voided_at FROM call WHERE id = ?').get(callId) as
      | { id: string; lead_id: string; voided_at: string | null }
      | undefined;
    if (!call) throw new DomainError('call not found', 404);
    if (call.voided_at) throw new DomainError('this call was undone; log a new one instead', 409);
    const cur = currentOutcome(db, callId) ?? null;
    if ((cur?.id ?? null) !== (input.expected_current_id ?? null)) {
      throw new DomainError('outcome was changed elsewhere; reload and try again', 409);
    }
    const o = getOutcome(db, input.outcome_code);
    const due = checkIso(input.callback_due_at, 'callback time');
    if (o.requires_callback_time && !due) throw new DomainError('a callback needs a date and time');
    const id = uuidv7();
    db.prepare(
      `INSERT INTO call_outcome (id, call_id, outcome_code, entered_at, supersedes_id, callback_due_at, callback_any_time, note, do_not_call)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
      id, callId, o.code, nowIso(), cur?.id ?? null, due, due && input.callback_any_time ? 1 : 0, input.note?.trim() || null,
      (input.do_not_call ?? !!cur?.do_not_call) ? 1 : 0,
    );
    // No longer an appointment set: the time typed for it goes too.
    if (!outcomeDef(o.code)?.apptSet) cancelAppointmentsOfCall(db, callId);
    if (call.lead_id) retagChangedOutcome(db, callId, call.lead_id, o.code, nowIso());
    if (call.lead_id) rebuildLeadState(db, [call.lead_id]);
    return { outcome_id: id };
  })();
}

export function addLeadAction(db: DB, leadId: string, action: 'skip' | 'mark_dead' | 'restore', reason?: string | null) {
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM lead WHERE id = ?').get(leadId)) throw new DomainError('lead not found', 404);
    const id = uuidv7();
    db.prepare('INSERT INTO lead_action (id, lead_id, action, reason, created_at) VALUES (?,?,?,?,?)').run(
      id, leadId, action, reason?.trim() || null, nowIso(),
    );
    rebuildLeadState(db, [leadId]);
    return { action_id: id };
  })();
}

/**
 * Makes these leads come back on a plan of steps (a rule's "Make it come back"): the newest plan replaces any before it.
 * Each step is a callback, timed from now and then from each try nobody answered (lead_state works it out).
 */
export function setComeback(db: DB, leadIds: string[], steps: string[], by: { rule_id: string; rule_name: string }, now = nowIso()): number {
  if (!leadIds.length) return 0;
  return db.transaction(() => {
    const ins = db.prepare('INSERT INTO lead_comeback (id, lead_id, set_at, steps_json, rule_id, rule_name) VALUES (?,?,?,?,?,?)');
    for (const id of leadIds) ins.run(uuidv7(), id, now, JSON.stringify(steps), by.rule_id, by.rule_name);
    rebuildLeadState(db, leadIds, now);
    return leadIds.length;
  })();
}

export function addNote(db: DB, leadId: string, body: string, callId?: string | null) {
  const text = body?.trim();
  if (!text) throw new DomainError('note is empty');
  if (text.length > 10_000) throw new DomainError('note is too long');
  if (!db.prepare('SELECT 1 FROM lead WHERE id = ?').get(leadId)) throw new DomainError('lead not found', 404);
  const id = uuidv7();
  db.prepare('INSERT INTO note (id, lead_id, call_id, body, created_at) VALUES (?,?,?,?,?)').run(id, leadId, callId ?? null, text, nowIso());
  return { note_id: id };
}

type NoteRow = { id: string; lead_id: string; call_id: string | null; body: string; replaces_id: string | null; created_at: string; edited_at: string | null; deleted_at: string | null };

/** A note you can still change: it exists, isn't deleted, and no edit has replaced it. */
function currentNote(db: DB, noteId: string): NoteRow {
  const n = db.prepare('SELECT * FROM note WHERE id = ?').get(noteId) as NoteRow | undefined;
  if (!n) throw new DomainError('note not found', 404);
  if (n.deleted_at) throw new DomainError('this note was deleted', 409);
  if (db.prepare('SELECT 1 FROM note WHERE replaces_id = ?').get(noteId)) throw new DomainError('this note was changed since; reload the lead', 409);
  return n;
}

/**
 * Edits a note. Notes are append-only: the new text is a new note that replaces the old one, keeping its time and
 * call (so it stays in its place in the list) and saying when it was edited.
 */
export function editNote(db: DB, noteId: string, body: string) {
  const text = body?.trim();
  if (!text) throw new DomainError('note is empty');
  if (text.length > 10_000) throw new DomainError('note is too long');
  return db.transaction(() => {
    const old = currentNote(db, noteId);
    if (text === old.body) return { note_id: old.id };
    const id = uuidv7();
    const now = nowIso();
    db.prepare('INSERT INTO note (id, lead_id, call_id, body, replaces_id, created_at, edited_at) VALUES (?,?,?,?,?,?,?)').run(
      id, old.lead_id, old.call_id, text, old.id, old.created_at, now,
    );
    audit(db, 'note', id, 'update', { id: old.id, body: old.body }, { id, body: text }, now);
    return { note_id: id };
  })();
}

/** Deletes a note: it is marked deleted and drops off the lead, but its text stays in the table and the audit log. */
export function deleteNote(db: DB, noteId: string) {
  return db.transaction(() => {
    const old = currentNote(db, noteId);
    const now = nowIso();
    db.prepare('UPDATE note SET deleted_at = ? WHERE id = ?').run(now, noteId);
    audit(db, 'note', noteId, 'delete', { body: old.body }, null, now);
    return { ok: true };
  })();
}

/** Active outcome codes, in key order, each saying whether it has a button on the Calling screen. */
export function activeOutcomeCodes(db: DB) {
  const over = loadOutcomeOverrides(db);
  const rows = db.prepare('SELECT * FROM outcome_code WHERE active = 1 ORDER BY sort_order').all() as { code: string }[];
  return rows.map((r) => ({ ...r, offered: over[r.code]?.offered ?? outcomeDef(r.code)?.offered ?? true }));
}

/**
 * Call history for the Calls page: newest first, at most 2000, filtered by dates, outcome, search, county groups
 * and caller ID (`fromNumber`: a number's id, or 'none' for calls with no caller ID).
 */
export function callHistory(
  db: DB,
  q: { from?: string; to?: string; outcome?: string; search?: string; counties?: string[]; areaCodes?: string[]; fromNumber?: string },
) {
  const group = groupWhere('l.county_key', q);
  const search = searchWhere(q.search);
  const rows = db
    .prepare(
      `SELECT c.id, c.lead_id, c.channel, c.provider, c.ring_seconds, c.from_number_id, c.from_e164, c.to_e164, c.requested_at, c.state, c.talk_seconds, c.dial_count, c.lead_seconds, c.voided_at,
              c.time_known,
              ${LEAD_NAME} lead_name, l.county, n.label from_label,
              (SELECT o.outcome_code FROM call_outcome o WHERE o.call_id = c.id
                 AND ${CURRENT_OUTCOME} ORDER BY o.entered_at DESC LIMIT 1) outcome_code,
              (SELECT CASE WHEN o.button_id IS NOT o.outcome_code THEN o.button_label END FROM call_outcome o WHERE o.call_id = c.id
                 AND ${CURRENT_OUTCOME} ORDER BY o.entered_at DESC LIMIT 1) button_label
       FROM call c LEFT JOIN lead l ON l.id = c.lead_id LEFT JOIN caller_number n ON n.id = c.from_number_id
       WHERE (@from IS NULL OR c.requested_at >= @from) AND (@to IS NULL OR c.requested_at < @to)
         AND (@fromNumber IS NULL OR (@fromNumber = 'none' AND c.from_number_id IS NULL) OR c.from_number_id = @fromNumber)
         AND ${group.sql} AND ${search.sql}
       ORDER BY c.requested_at DESC LIMIT 2000`,
    )
    .all({ from: q.from ?? null, to: q.to ?? null, fromNumber: q.fromNumber || null, ...group.params, ...search.params }) as { outcome_code: string | null }[];
  return rows.filter((r) => !q.outcome || r.outcome_code === q.outcome);
}

/**
 * Sets the caller ID on many calls at once, e.g. a morning of calls made from the wrong number.
 * `numberId` null clears it ("no caller ID recorded"). Undone calls and calls already on that number are skipped.
 * Each change is kept in the call's events and in audit_log, and the leads' remembered numbers are recalculated.
 */
export function changeCallerId(db: DB, callIds: string[], numberId: string | null) {
  return db.transaction(() => {
    let e164: string | null = null;
    if (numberId) {
      const n = db.prepare('SELECT e164 FROM caller_number WHERE id = ?').get(numberId) as { e164: string } | undefined;
      if (!n) throw new DomainError('caller ID number not found');
      e164 = n.e164;
    }
    const get = db.prepare('SELECT id, lead_id, from_number_id, from_e164, voided_at FROM call WHERE id = ?');
    const set = db.prepare('UPDATE call SET from_number_id = ?, from_e164 = ? WHERE id = ?');
    const event = db.prepare(
      `INSERT INTO call_event (id, call_id, source, dedup_key, event_type_raw, event_type, occurred_at, received_at, payload_json)
       VALUES (?, ?, 'manual', ?, 'manual.caller_id_changed', 'call.caller_id_changed', ?, ?, ?)`,
    );
    const now = nowIso();
    const leads = new Set<string>();
    let changed = 0, undone = 0, same = 0, missing = 0;
    for (const id of new Set(callIds)) {
      const c = get.get(id) as
        | { id: string; lead_id: string | null; from_number_id: string | null; from_e164: string | null; voided_at: string | null }
        | undefined;
      if (!c) { missing++; continue; }
      if (c.voided_at) { undone++; continue; }
      if (c.from_number_id === numberId && c.from_e164 === e164) { same++; continue; }
      const before = { from_number_id: c.from_number_id, from_e164: c.from_e164 };
      const after = { from_number_id: numberId, from_e164: e164 };
      set.run(numberId, e164, c.id);
      event.run(uuidv7(), c.id, `caller_id:${c.id}:${uuidv7()}`, now, now, JSON.stringify({ before, after }));
      audit(db, 'call', c.id, 'caller_id_changed', before, after, now);
      if (c.lead_id) leads.add(c.lead_id);
      changed++;
    }
    if (leads.size) rebuildLeadState(db, [...leads]);
    return { changed, skipped: { undone, same, missing } };
  })();
}
