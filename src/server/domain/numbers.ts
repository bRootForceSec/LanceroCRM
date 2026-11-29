import type { DB } from '../db/connection.js';
import { CURRENT_OUTCOME } from '../db/sql.js';
import { nowIso, uuidv7 } from '../ids.js';
import { DomainError } from '../core/errors.js';
import { audit } from '../core/audit.js';
import { normalizeUsPhone } from './normalize.js';
import { sqlCodes } from '../db/outcomeCodes.js';
import { RELEASE_AFTER_DAYS } from '../../shared/phone.js';

// Caller ID numbers: how each one is doing, and the reputation checks you do by hand. Numbers are only bought when
// you pick one in New number (Phone.buyNumber); the one it replaces is released RELEASE_AFTER_DAYS later unless you keep it.

export const REPUTATION_CHECKS = [
  { item: 'free_caller_registry', label: 'Registered at the Free Caller Registry (freecallerregistry.com)' },
  { item: 'cnam', label: 'Caller name (CNAM) set with your phone provider' },
  { item: 'test_att', label: 'Test call to an AT&T phone shows no spam label' },
  { item: 'test_tmobile', label: 'Test call to a T-Mobile phone shows no spam label' },
  { item: 'test_verizon', label: 'Test call to a Verizon phone shows no spam label' },
  { item: 'lookup_apps', label: 'No spam reports on Hiya, Robokiller or Nomorobo' },
] as const;

const DAY = 86_400_000;

/** Every caller ID number, retired ones last. */
export function listNumbers(db: DB) {
  return db.prepare("SELECT * FROM caller_number ORDER BY status = 'retired', created_at").all();
}

export function addNumber(db: DB, input: { number: string; label?: string | null; notes?: string | null }) {
  const p = normalizeUsPhone(input.number);
  if (!p.value) throw new DomainError(p.problem ?? 'enter a US phone number');
  if (db.prepare('SELECT 1 FROM caller_number WHERE e164 = ?').get(p.value)) throw new DomainError('that number is already listed', 409);
  const id = uuidv7();
  const now = nowIso();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO caller_number (id, e164, label, provider, status, acquired_at, notes, created_at) VALUES (?,?,?, 'manual', 'active', ?, ?, ?)`,
    ).run(id, p.value, input.label?.trim() || null, now, input.notes ?? null, now);
    audit(db, 'caller_number', id, 'insert', null, { e164: p.value, label: input.label });
  })();
  return { id };
}

export interface NumberPatch {
  label?: string | null;
  status?: 'active' | 'standby' | 'retired';
  retire_reason?: string | null;
  reputation_status?: 'unchecked' | 'clear' | 'flagged' | 'investigating';
  notes?: string | null;
}

/** Changes a number's label, status, reputation or notes. Fields left out keep their value. */
export function updateNumber(db: DB, id: string, b: NumberPatch) {
  const old = db.prepare('SELECT * FROM caller_number WHERE id = ?').get(id) as any;
  if (!old) throw new DomainError('number not found', 404);
  if (old.released_at && b.status && b.status !== 'retired') throw new DomainError('that number was given back to Twilio, so it can\'t be used again');
  const now = nowIso();
  const next = {
    label: b.label !== undefined ? b.label?.trim() || null : old.label,
    status: b.status ?? old.status,
    retired_at: b.status === 'retired' && old.status !== 'retired' ? now : b.status && b.status !== 'retired' ? null : old.retired_at,
    retire_reason: b.retire_reason !== undefined ? b.retire_reason : old.retire_reason,
    reputation_status: b.reputation_status ?? old.reputation_status,
    reputation_updated_at: b.reputation_status && b.reputation_status !== old.reputation_status ? now : old.reputation_updated_at,
    notes: b.notes !== undefined ? b.notes : old.notes,
    // Back in use: it's no longer waiting to be released.
    release_after: b.status && b.status !== 'retired' ? null : old.release_after,
  };
  db.transaction(() => {
    db.prepare(
      `UPDATE caller_number SET label=@label, status=@status, retired_at=@retired_at, retire_reason=@retire_reason,
       reputation_status=@reputation_status, reputation_updated_at=@reputation_updated_at, notes=@notes, release_after=@release_after WHERE id=@id`,
    ).run({ ...next, id });
    audit(db, 'caller_number', id, 'update', old, next);
  })();
}

/** Calls, dials, contact rate and appointments for each number. `todayFrom` is the start of your day. */
export function numberStats(db: DB, todayFrom: string, now = new Date()) {
  const since7 = new Date(now.getTime() - 7 * DAY).toISOString();
  const since30 = new Date(now.getTime() - 30 * DAY).toISOString();
  const rows = db
    .prepare(
      `WITH c AS (
         SELECT c.from_number_id id, c.requested_at, c.dial_count, coalesce(oc.counts_as_human_contact, 0) h, o.outcome_code
         FROM call c
         LEFT JOIN call_outcome o ON o.call_id = c.id AND ${CURRENT_OUTCOME}
         LEFT JOIN outcome_code oc ON oc.code = o.outcome_code
         WHERE c.from_number_id IS NOT NULL AND c.initiation_result = 'accepted' AND c.voided_at IS NULL AND c.time_known = 1
           -- First calls only, like the top bar and Reports: an appointment call says nothing about the caller ID.
           AND coalesce(oc.kind, 'first_call') = 'first_call')
       SELECT n.id,
         (SELECT count(*) FROM c WHERE c.id = n.id AND requested_at >= @today) calls_today,
         (SELECT coalesce(sum(dial_count), 0) FROM c WHERE c.id = n.id AND requested_at >= @today) dials_today,
         (SELECT count(*) FROM c WHERE c.id = n.id AND requested_at >= @d7) calls_7d,
         (SELECT coalesce(sum(dial_count), 0) FROM c WHERE c.id = n.id AND requested_at >= @d7) dials_7d,
         (SELECT count(*) FROM c WHERE c.id = n.id AND requested_at >= @d7 AND h = 1) contacts_7d,
         (SELECT count(*) FROM c WHERE c.id = n.id AND requested_at >= @d30) calls_30d,
         (SELECT coalesce(sum(dial_count), 0) FROM c WHERE c.id = n.id AND requested_at >= @d30) dials_30d,
         (SELECT count(*) FROM c WHERE c.id = n.id AND outcome_code IN ${sqlCodes((o) => o.apptSet)}) appointments
       FROM caller_number n`,
    )
    .all({ today: todayFrom, d7: since7, d30: since30 }) as Record<string, number | string>[];
  return rows.map((r) => ({ ...r, contact_rate_7d: Number(r.calls_7d) > 0 ? Number(r.contacts_7d) / Number(r.calls_7d) : null }));
}

/** The current state of each checklist item for a number, plus when it was last changed. */
export function numberChecks(db: DB, numberId: string) {
  const rows = db
    .prepare(
      `SELECT k.* FROM caller_number_check k WHERE k.number_id = ? AND k.id = (
         SELECT k2.id FROM caller_number_check k2 WHERE k2.number_id = k.number_id AND k2.item = k.item ORDER BY k2.created_at DESC, k2.id DESC LIMIT 1)`,
    )
    .all(numberId) as { item: string; checked_on: string | null; result: string | null; note: string | null; created_at: string }[];
  const by = new Map(rows.map((r) => [r.item, r]));
  return REPUTATION_CHECKS.map((c) => ({ ...c, checked_on: by.get(c.item)?.checked_on ?? null, result: by.get(c.item)?.result ?? null, note: by.get(c.item)?.note ?? null }));
}

export function recordNumberCheck(
  db: DB,
  numberId: string,
  input: { item: string; checked_on: string | null; result: 'ok' | 'problem' | null; note?: string | null },
) {
  if (!db.prepare('SELECT 1 FROM caller_number WHERE id = ?').get(numberId)) throw new DomainError('number not found', 404);
  if (!REPUTATION_CHECKS.some((c) => c.item === input.item)) throw new DomainError('unknown checklist item');
  if (input.checked_on && !/^\d{4}-\d{2}-\d{2}$/.test(input.checked_on)) throw new DomainError('enter the date as YYYY-MM-DD');
  db.prepare('INSERT INTO caller_number_check (id, number_id, item, checked_on, result, note, created_at) VALUES (?,?,?,?,?,?,?)').run(
    uuidv7(), numberId, input.item, input.checked_on, input.checked_on ? input.result ?? 'ok' : null, input.note?.trim() || null, nowIso(),
  );
  return numberChecks(db, numberId);
}

type NumberRow = { id: string; e164: string; label: string | null; provider: string; provider_number_id: string | null; status: string; release_after: string | null; released_at: string | null };

/**
 * A number bought with New number: listed as active, with Twilio's id. The number it replaces (the caller ID you were
 * using) is retired as burned; if it's a Twilio number, it's released RELEASE_AFTER_DAYS from now, so leads who call it
 * back still ring the CRM until then.
 */
export function addBoughtNumber(db: DB, bought: { e164: string; sid: string; label: string | null }, replacesId: string | null, now = nowIso()) {
  return db.transaction(() => {
    const id = uuidv7();
    db.prepare(
      `INSERT INTO caller_number (id, e164, label, provider, provider_number_id, status, acquired_at, created_at) VALUES (?,?,?, 'twilio', ?, 'active', ?, ?)`,
    ).run(id, bought.e164, bought.label, bought.sid, now, now);
    audit(db, 'caller_number', id, 'insert', null, { e164: bought.e164, label: bought.label, provider: 'twilio', provider_number_id: bought.sid }, now);
    let replaced: { id: string; e164: string; release_after: string | null } | null = null;
    if (replacesId) {
      const old = db.prepare('SELECT * FROM caller_number WHERE id = ?').get(replacesId) as NumberRow | undefined;
      if (old && old.status !== 'retired') {
        const releaseAfter = old.provider === 'twilio' && old.provider_number_id && !old.released_at
          ? new Date(Date.parse(now) + RELEASE_AFTER_DAYS * DAY).toISOString() : null;
        const reason = `burned: replaced by ${bought.e164}`;
        db.prepare("UPDATE caller_number SET status = 'retired', retired_at = ?, retire_reason = ?, release_after = ? WHERE id = ?").run(now, reason, releaseAfter, old.id);
        audit(db, 'caller_number', old.id, 'update', { status: old.status }, { status: 'retired', retire_reason: reason, release_after: releaseAfter }, now);
        replaced = { id: old.id, e164: old.e164, release_after: releaseAfter };
      }
    }
    return { id, e164: bought.e164, replaced };
  })();
}

/** Keeps a retired number instead of releasing it to Twilio. */
export function keepNumber(db: DB, id: string, now = nowIso()) {
  const old = db.prepare('SELECT * FROM caller_number WHERE id = ?').get(id) as NumberRow | undefined;
  if (!old) throw new DomainError('number not found', 404);
  if (!old.release_after) return;
  db.transaction(() => {
    db.prepare('UPDATE caller_number SET release_after = NULL WHERE id = ?').run(id);
    audit(db, 'caller_number', id, 'update', { release_after: old.release_after }, { release_after: null }, now);
  })();
}

/** Twilio numbers whose 14 days are up: to be given back. */
export function numbersToRelease(db: DB, now = nowIso()) {
  return db.prepare(
    `SELECT id, e164, provider_number_id FROM caller_number
     WHERE provider = 'twilio' AND status = 'retired' AND release_after IS NOT NULL AND release_after <= ? AND released_at IS NULL AND provider_number_id IS NOT NULL`,
  ).all(now) as { id: string; e164: string; provider_number_id: string }[];
}

export function markReleased(db: DB, id: string, now = nowIso()) {
  db.transaction(() => {
    db.prepare('UPDATE caller_number SET released_at = ?, release_after = NULL WHERE id = ?').run(now, id);
    audit(db, 'caller_number', id, 'update', { released_at: null }, { released_at: now }, now);
  })();
}
