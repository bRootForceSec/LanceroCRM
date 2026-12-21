import * as z from 'zod/v4';
import type { DB } from '../db/connection.js';
import type { Secrets } from '../ai/settings.js';
import { getSetting, setSetting } from '../core/settings.js';
import { DomainError } from '../core/errors.js';
import { LEAD_NAME } from '../db/sql.js';
import { nowIso, uuidv7 } from '../ids.js';
import type { Fetch } from './googleCalendar.js';
import { TwilioApi, voiceToken, type CallRecord, type TwilioCreds } from './twilio.js';
import { addBoughtNumber, markReleased, numbersToRelease } from './numbers.js';
import { findCallsIn, recordingOf } from './callsIn.js';
import {
  DEFAULT_PHONE, PhoneSettings, TWILIO_SECRETS, TwilioKeys, outgoingUrlFor, twimlBins,
  legDone, type AvailableNumber, type DialStarted, type DialState, type LegStatus, type PhoneProviderName, type PhoneStatus, type PhoneToken,
  type RoomStatus, type TwilioBalance,
} from '../../shared/phone.js';

// Calling from the computer (shared/phone.ts). The browser places the call; this keeps a row per dial (phone_dial),
// fills in ring and talk time from what the browser saw and then from Twilio's record of the call, and joins the
// dials to the call when you save its outcome (logManualCall's dial_ids). Call only calls: nothing here limits how
// often, or when, you dial. Until your Twilio keys and TwiML App are saved, the fake phone stands in.

const SETTINGS = 'phone';
/** Twilio's record is looked up a few times after a call ends, then left (Diagnostics shows the ones never confirmed). */
const RECORD_TRIES = 6;

export function loadPhoneSettings(db: DB): PhoneSettings {
  const r = PhoneSettings.safeParse({ ...DEFAULT_PHONE, ...getSetting<object>(db, SETTINGS) });
  return r.success ? r.data : DEFAULT_PHONE;
}

interface DialRow {
  id: string;
  lead_id: string;
  call_id: string | null;
  provider: PhoneProviderName;
  provider_call_id: string | null;
  to_e164: string;
  from_number_id: string | null;
  from_e164: string | null;
  requested_at: string;
  state: DialState;
  answered_at: string | null;
  ended_at: string | null;
  ring_seconds: number | null;
  talk_seconds: number | null;
  hangup_cause: string | null;
  error: string | null;
  confirmed_by: 'client' | 'provider';
  record_tries: number;
}

const getDial = (db: DB, id: string) => db.prepare('SELECT * FROM phone_dial WHERE id = ?').get(id) as DialRow | undefined;
const secsBetween = (a: string | null, b: string | null) => (a && b ? Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000)) : null);

/** +13175550100 as (317) 555-0100, for messages. */
const fmtE164 = (e: string) => (/^\+1\d{10}$/.test(e) ? `(${e.slice(2, 5)}) ${e.slice(5, 8)}-${e.slice(8)}` : e);

export const DialInput = z.object({
  lead_id: z.string().min(1).max(64),
  to_e164: z.string().regex(/^\+\d{8,15}$/, 'not a phone number'),
  from_number_id: z.string().max(64).nullish(),
  idempotency_key: z.string().min(8).max(100),
});

/** A dial you placed: a row for it, and what the browser hands Twilio. The same key twice gives back the first. */
export function startDial(db: DB, provider: PhoneProviderName, input: z.infer<typeof DialInput>, now = nowIso()): DialStarted {
  return db.transaction(() => {
    const existing = db.prepare('SELECT * FROM phone_dial WHERE idempotency_key = ?').get(input.idempotency_key) as DialRow | undefined;
    if (existing) return { dial_id: existing.id, provider: existing.provider, to_e164: existing.to_e164, from_e164: existing.from_e164, duplicate: true };
    if (!db.prepare('SELECT 1 FROM lead WHERE id = ?').get(input.lead_id)) throw new DomainError('lead not found', 404);
    if (!db.prepare('SELECT 1 FROM lead_number WHERE lead_id = ? AND e164 = ?').get(input.lead_id, input.to_e164)) {
      throw new DomainError("that number isn't one of this lead's numbers");
    }
    let from: string | null = null;
    if (input.from_number_id) {
      const n = db.prepare('SELECT e164, status FROM caller_number WHERE id = ?').get(input.from_number_id) as { e164: string; status: string } | undefined;
      if (!n) throw new DomainError('caller ID number not found');
      if (n.status === 'retired') throw new DomainError('that caller ID number is retired');
      from = n.e164;
    } else if (provider === 'twilio') {
      throw new DomainError('pick the caller ID to call from first (Numbers)');
    }
    const id = uuidv7();
    db.prepare(
      `INSERT INTO phone_dial (id, lead_id, provider, idempotency_key, to_e164, from_number_id, from_e164, requested_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(id, input.lead_id, provider, input.idempotency_key, input.to_e164, input.from_number_id ?? null, from, now);
    return { dial_id: id, provider, to_e164: input.to_e164, from_e164: from, duplicate: false };
  })();
}

export const BuyInput = z.object({
  e164: z.string().regex(/^\+1[2-9]\d{9}$/, 'not a US number'),
  label: z.string().trim().max(60).nullish(),
  /** The caller ID it replaces: retired as burned. */
  replaces_number_id: z.string().max(64).nullish(),
});

export const DialEvent = z.object({
  state: z.enum(['ringing', 'answered', 'ended', 'failed']),
  /** When it happened in the browser; defaults to now. */
  at: z.iso.datetime().nullish(),
  /** Twilio's CallSid for the browser's call, once Twilio gave it. */
  provider_call_id: z.string().regex(/^CA[0-9a-f]{32}$/i).nullish(),
  error: z.string().max(500).nullish(),
});

const ORDER: Record<DialState, number> = { requested: 0, ringing: 1, answered: 2, ended: 3, failed: 3 };

/**
 * What the browser saw on a dial. States only go forward (a late "ringing" after "ended" is ignored); once Twilio's
 * record is in, it wins over the browser's times.
 */
export function dialEvent(db: DB, dialId: string, ev: z.infer<typeof DialEvent>, now = nowIso()): DialRow {
  return db.transaction(() => {
    const d = getDial(db, dialId);
    if (!d) throw new DomainError('dial not found', 404);
    const at = ev.at && ev.at <= now ? new Date(ev.at).toISOString() : now;
    const sid = d.provider_call_id ?? ev.provider_call_id ?? null;
    if (ORDER[ev.state] <= ORDER[d.state]) {
      if (sid !== d.provider_call_id) db.prepare('UPDATE phone_dial SET provider_call_id = ? WHERE id = ?').run(sid, d.id);
      return getDial(db, d.id)!;
    }
    const answeredAt = ev.state === 'answered' ? at : d.answered_at;
    const done = ev.state === 'ended' || ev.state === 'failed';
    const endedAt = done ? at : null;
    const fromClient = d.confirmed_by === 'client';
    const ring = fromClient ? secsBetween(d.requested_at, answeredAt ?? endedAt) : d.ring_seconds;
    const talk = fromClient ? (done ? (answeredAt ? secsBetween(answeredAt, endedAt) : 0) : null) : d.talk_seconds;
    db.prepare(
      `UPDATE phone_dial SET state = ?, provider_call_id = ?, answered_at = ?, ended_at = coalesce(ended_at, ?),
         ring_seconds = ?, talk_seconds = ?, error = coalesce(?, error) WHERE id = ?`,
    ).run(ev.state, sid, answeredAt, endedAt, ring, talk, ev.error ?? null, d.id);
    if (d.call_id) syncCallFromDials(db, d.call_id);
    return getDial(db, d.id)!;
  })();
}

/** Twilio's record of a dial, put in. Once final, the dial's times are Twilio's. */
export function applyRecord(db: DB, dialId: string, rec: CallRecord | null, now = nowIso()) {
  db.transaction(() => {
    const d = getDial(db, dialId);
    if (!d) return;
    if (!rec || !rec.final) {
      db.prepare('UPDATE phone_dial SET record_tries = record_tries + 1, record_checked_at = ? WHERE id = ?').run(now, d.id);
      return;
    }
    db.prepare(
      `UPDATE phone_dial SET confirmed_by = 'provider', record_json = ?, record_checked_at = ?, record_tries = record_tries + 1,
         state = CASE WHEN state IN ('ended','failed') THEN state ELSE 'ended' END,
         answered_at = ?, ended_at = coalesce(?, ended_at), ring_seconds = coalesce(?, ring_seconds), talk_seconds = ?, hangup_cause = ?
       WHERE id = ?`,
    ).run(JSON.stringify(rec.raw), now, rec.answered_at, rec.ended_at, rec.ring_seconds, rec.talk_seconds ?? 0, rec.hangup_cause, d.id);
    if (d.call_id) {
      db.prepare(
        `INSERT OR IGNORE INTO call_event (id, call_id, source, provider, provider_event_id, dedup_key, event_type_raw, event_type, occurred_at, received_at, payload_json)
         VALUES (?, ?, 'reconciliation', ?, ?, ?, 'twilio.call_record', 'call.record_reconciled', ?, ?, ?)`,
      ).run(uuidv7(), d.call_id, d.provider, d.provider_call_id, `record:${d.id}`, rec.ended_at ?? now, now, JSON.stringify({ dial_id: d.id, ...rec, raw: undefined }));
      syncCallFromDials(db, d.call_id);
    }
  })();
}

/**
 * Joins the dials you placed to the call you saved (logManualCall). Talk time you typed yourself stays; otherwise the
 * call's ring and talk time are its dials', and they follow Twilio's record when it comes in later.
 */
export function attachDials(db: DB, callId: string, leadId: string, dialIds: string[], typedTalk: boolean, now = nowIso()) {
  if (!dialIds.length) return;
  const get = db.prepare('SELECT id, lead_id, call_id FROM phone_dial WHERE id = ?');
  for (const id of new Set(dialIds)) {
    const d = get.get(id) as { id: string; lead_id: string; call_id: string | null } | undefined;
    if (!d) throw new DomainError('a dial on this call was not found');
    if (d.lead_id !== leadId) throw new DomainError('a dial on this call was to another lead');
    if (d.call_id && d.call_id !== callId) throw new DomainError('a dial on this call is already on another call', 409);
  }
  const ids = JSON.stringify([...new Set(dialIds)]);
  db.prepare('UPDATE phone_dial SET call_id = ? WHERE id IN (SELECT value FROM json_each(?))').run(callId, ids);
  db.prepare('UPDATE call SET provider_refs_json = ? WHERE id = ?').run(JSON.stringify({ talk_from_dials: !typedTalk }), callId);
  db.prepare(
    `INSERT INTO call_event (id, call_id, source, dedup_key, event_type_raw, event_type, occurred_at, received_at, payload_json)
     VALUES (?, ?, 'client_sdk', ?, 'phone.dials_attached', 'call.dials_attached', ?, ?, ?)`,
  ).run(uuidv7(), callId, `dials:${callId}:${uuidv7()}`, now, now, ids);
  syncCallFromDials(db, callId);
}

/** An undone call lets go of its dials, so the call you save again in its place takes them. */
export function detachDials(db: DB, callId: string): string[] {
  const ids = (db.prepare('SELECT id FROM phone_dial WHERE call_id = ? ORDER BY requested_at').all(callId) as { id: string }[]).map((r) => r.id);
  db.prepare('UPDATE phone_dial SET call_id = NULL WHERE call_id = ?').run(callId);
  return ids;
}

/** The dials of a call (oldest first) worked into the call's provider, ring and talk time and how it ended. */
function syncCallFromDials(db: DB, callId: string) {
  const ds = db.prepare('SELECT * FROM phone_dial WHERE call_id = ? ORDER BY requested_at').all(callId) as DialRow[];
  if (!ds.length) return;
  const c = db.prepare('SELECT provider_refs_json FROM call WHERE id = ?').get(callId) as { provider_refs_json: string | null } | undefined;
  if (!c) return;
  let talkFromDials = true;
  try {
    talkFromDials = (JSON.parse(c.provider_refs_json ?? '{}') as { talk_from_dials?: boolean }).talk_from_dials !== false;
  } catch {
    // Not ours (an older call): the dials fill it in.
  }
  const last = ds[ds.length - 1]!;
  const answered = [...ds].reverse().find((d) => d.answered_at) ?? null;
  const sum = (k: 'ring_seconds' | 'talk_seconds') => (ds.some((d) => d[k] != null) ? ds.reduce((n, d) => n + (d[k] ?? 0), 0) : null);
  const confirmed = ds.every((d) => d.confirmed_by === 'provider');
  db.prepare(
    `UPDATE call SET provider = ?, provider_session_id = ?, ring_seconds = ?, answered_at = ?, hangup_cause = ?, state_confirmed_by = ?,
       talk_seconds = CASE WHEN ? THEN ? ELSE talk_seconds END, derived_at = ?
     WHERE id = ?`,
  ).run(
    last.provider, last.provider_call_id, sum('ring_seconds'), answered?.answered_at ?? null, last.hangup_cause ?? last.error ?? null,
    confirmed ? 'provider' : 'client', talkFromDials ? 1 : 0, sum('talk_seconds'), nowIso(), callId,
  );
}

/** Dials that need a look: Twilio never confirmed them, they failed, or no outcome was saved for them. Newest first. */
export function phoneDiagnostics(db: DB, now = nowIso()) {
  const rows = db.prepare(
    `SELECT d.id, d.lead_id, ${LEAD_NAME} lead_name, d.provider, d.provider_call_id, d.to_e164, d.from_e164, d.requested_at, d.state,
            d.ring_seconds, d.talk_seconds, d.hangup_cause, d.error, d.confirmed_by, d.record_tries, d.call_id
     FROM phone_dial d JOIN lead l ON l.id = d.lead_id
     WHERE d.requested_at >= datetime(?, '-14 days')
       AND (d.error IS NOT NULL OR d.state = 'failed' OR d.call_id IS NULL OR (d.provider = 'twilio' AND d.confirmed_by = 'client'))
     ORDER BY d.requested_at DESC LIMIT 200`,
  ).all(now) as (Omit<DialRow, 'answered_at' | 'ended_at' | 'from_number_id'> & { lead_name: string })[];
  return rows.map((r) => ({
    ...r,
    problems: [
      r.error ? r.error : null,
      r.state === 'failed' && !r.error ? "the call didn't go through" : null,
      r.provider === 'twilio' && r.confirmed_by === 'client' ? (r.provider_call_id ? 'Twilio has not confirmed this call yet' : 'Twilio never gave this call an id') : null,
      r.call_id ? null : 'no outcome saved for it',
    ].filter((x): x is string => !!x),
  }));
}

/** A 3-way room going now: its id once looked up, the lead's call, and who you added. */
interface Room {
  sid: string | null;
  lead: { sid: string; hold: boolean } | null;
  others: { sid: string; to: string; hold: boolean }[];
}

/**
 * The phone, one per server: which provider places calls, your keys and settings, the browser's token, and looking
 * up Twilio's record of calls after they end (soon after each one, and every few minutes for any still missing).
 */
export class Phone {
  private timer: NodeJS.Timeout | null = null;
  /** Looks for calls to your numbers every minute, so a missed call shows soon after. */
  private inTimer: NodeJS.Timeout | null = null;
  private checkingIn = false;
  private soon: NodeJS.Timeout | null = null;
  private busy = false;
  /** The numbers Twilio lets you call from, as last read (looked up again after a few minutes, or on a miss). */
  private callerIdsRead: { at: number; ids: Set<string> } | null = null;
  /** 3-way rooms going now, by dial: the lead's call and who you added. Only while the call is on. */
  private rooms = new Map<string, Room>();

  constructor(
    private db: DB,
    private secrets: Secrets,
    private fetcher?: Fetch,
    private warn: (m: string) => void = () => {},
  ) {}

  private creds(): TwilioCreds | null {
    const [account_sid, api_key_sid, api_key_secret] = TWILIO_SECRETS.map((n) => this.secrets.get(n));
    return account_sid && api_key_sid && api_key_secret ? { account_sid, api_key_sid, api_key_secret } : null;
  }

  /** Texts to one of your numbers (newest first), or null when the Twilio keys aren't saved. */
  async textsTo(e164: string) {
    const c = this.creds();
    return c ? new TwilioApi(c, this.fetcher).messagesTo(e164) : null;
  }

  /** Your Twilio credit left, or null when the Twilio keys aren't saved. */
  async balance(): Promise<TwilioBalance | null> {
    const c = this.creds();
    return c ? new TwilioApi(c, this.fetcher).balance() : null;
  }

  provider(): PhoneProviderName {
    return this.creds() && loadPhoneSettings(this.db).twiml_app_sid ? 'twilio' : 'fake';
  }

  status(): PhoneStatus {
    const settings = loadPhoneSettings(this.db);
    const saved = Object.fromEntries(TWILIO_SECRETS.map((n) => [n, !!this.secrets.get(n)])) as PhoneStatus['saved'];
    const missing = [
      !saved.twilio_account_sid || !saved.twilio_api_key_sid || !saved.twilio_api_key_secret ? 'your Twilio Account SID and API key' : null,
      !settings.twiml_app_sid ? 'the SID of your TwiML App' : null,
    ].filter((x): x is string => !!x);
    return { provider: this.provider(), settings, saved, missing, twiml: twimlBins(settings.identity, settings.voicemail_greeting, settings.greeting_url) };
  }

  saveKeys(input: unknown): PhoneStatus {
    const k = TwilioKeys.parse(input);
    this.secrets.set('twilio_account_sid', k.account_sid);
    this.secrets.set('twilio_api_key_sid', k.api_key_sid);
    this.secrets.set('twilio_api_key_secret', k.api_key_secret);
    return this.status();
  }

  clearKeys(): PhoneStatus {
    for (const n of TWILIO_SECRETS) this.secrets.set(n, null);
    return this.status();
  }

  /**
   * Saves the settings. With Twilio set up, the TwiML App's Request URL follows the 3-way switch: turning it on points
   * the App at the "outgoing (3-way)" Bin, off at the "outgoing" one, and saving the App or that Bin's URL points it
   * again. Twilio is told first, so a switch Twilio refused isn't saved as done.
   */
  async saveSettings(input: unknown): Promise<PhoneStatus> {
    const was = loadPhoneSettings(this.db);
    const next = PhoneSettings.parse({ ...was, ...(input as object) });
    const c = this.creds();
    const url = outgoingUrlFor(next);
    if (c && next.twiml_app_sid) {
      if (next.three_way !== was.three_way && !url) {
        throw new DomainError(`Paste the "${next.three_way ? 'Outgoing (3-way)' : 'Outgoing'}" Bin's URL first, so the CRM can point your TwiML App at it.`);
      }
      if (url && (url !== outgoingUrlFor(was) || next.twiml_app_sid !== was.twiml_app_sid)) {
        await new TwilioApi(c, this.fetcher).setAppUrl(next.twiml_app_sid, url);
      }
    }
    setSetting(this.db, SETTINGS, next);
    return this.status();
  }

  /** Asks Twilio whether your keys and TwiML App work. */
  async check() {
    const c = this.creds();
    if (!c) throw new DomainError('save your Twilio Account SID and API key first');
    const st = loadPhoneSettings(this.db);
    return new TwilioApi(c, this.fetcher).check(st);
  }

  /**
   * The browser's phone signing in (the Calling screen opening, or its token running out). A dial still open from
   * before can't be live any more once the page that placed it is gone, so `fresh` ends them.
   */
  token(fresh: boolean, now = nowIso()): PhoneToken {
    if (fresh) {
      this.db.prepare(
        `UPDATE phone_dial SET state = 'ended', ended_at = coalesce(ended_at, ?), error = coalesce(error, 'the Calling screen was closed or reloaded during the call')
         WHERE state IN ('requested','ringing','answered')`,
      ).run(now);
    }
    const s = loadPhoneSettings(this.db);
    const c = this.creds();
    if (!c || !s.twiml_app_sid) return { provider: 'fake', identity: s.identity, three_way: s.three_way };
    return { provider: 'twilio', identity: s.identity, three_way: s.three_way, ...voiceToken(c, s.twiml_app_sid, s.identity, Date.parse(now)) };
  }

  /**
   * Starts a dial. Through Twilio, the caller ID has to be a number on your Twilio account (or one you verified there):
   * any other one (your cell, a number from before Twilio) is refused here with what to do, instead of Twilio hanging
   * up on the call. If Twilio can't be asked, the dial goes ahead.
   */
  async startDial(input: unknown, now = Date.now()): Promise<DialStarted> {
    const d = DialInput.parse(input);
    const provider = this.provider();
    const c = this.creds();
    if (provider === 'twilio' && c && d.from_number_id) {
      const from = (this.db.prepare('SELECT e164 FROM caller_number WHERE id = ?').get(d.from_number_id) as { e164: string } | undefined)?.e164;
      if (from && !(await this.canCallFrom(c, from, now))) {
        throw new DomainError(
          `${fmtE164(from)} isn't on your Twilio account, so Twilio can't call from it. To use it, call from that phone and pick the outcome here to log the call. Or pick one of your Twilio numbers as the caller ID.`,
        );
      }
    }
    const s = loadPhoneSettings(this.db);
    return { ...startDial(this.db, provider, d), three_way: s.three_way, record: s.record_calls };
  }

  // ---------- 3-way calls ----------
  // With `three_way` on, the outgoing Bin puts the browser in a conference room named for the dial. Once it's in, the
  // browser asks for the lead to be called into the room (`callLead`), then checks on the room every second (`room`).
  // Everything is the CRM calling Twilio's REST API; nothing comes in.

  private dialFor(dialId: string): DialRow {
    const d = getDial(this.db, dialId);
    if (!d) throw new DomainError('dial not found', 404);
    if (d.provider !== 'twilio') throw new DomainError('3-way calls need Twilio set up (Settings → Calling)');
    if (!d.from_e164) throw new DomainError('this dial has no caller ID to call from');
    return d;
  }

  private roomFor(dialId: string): Room {
    const r = this.rooms.get(dialId);
    if (!r) throw new DomainError('that call has ended', 409);
    return r;
  }

  /**
   * The browser is in the room: call the lead into it. If the browser's own call already dialed the lead, the TwiML
   * App still has the 1-to-1 Bin: then this calls nobody (no second call to the lead) and says so.
   */
  async callLead(dialId: string, input: unknown): Promise<{ lead_sid: string | null; problem: string | null }> {
    const { browser_sid } = z.object({ browser_sid: z.string().regex(/^CA[0-9a-f]{32}$/i) }).parse(input);
    const d = this.dialFor(dialId);
    const existing = this.rooms.get(dialId);
    if (existing?.lead) return { lead_sid: existing.lead.sid, problem: null };
    const api = this.api();
    if (await api.hasChildCalls(browser_sid)) {
      return { lead_sid: null, problem: '3-way calls are on, but your TwiML App still has the 1-to-1 outgoing Bin, so Add a caller and Hold won\'t work on this call. Save the "Outgoing (3-way)" Bin\'s URL in Settings → Calling, then turn 3-way calls off and on again.' };
    }
    const sid = await api.addParticipant(dialId, d.from_e164!, d.to_e164, 'lead');
    this.rooms.set(dialId, { sid: null, lead: { sid, hold: false }, others: [] });
    this.db.prepare('UPDATE phone_dial SET provider_call_id = ? WHERE id = ?').run(sid, dialId);
    return { lead_sid: sid, problem: null };
  }

  /** Where everyone in the room stands, from Twilio. */
  async room(dialId: string): Promise<RoomStatus> {
    const r = this.roomFor(dialId);
    const api = this.api();
    const status = (sid: string) => api.callStatus(sid).catch((): LegStatus => 'failed');
    const [lead, ...others] = await Promise.all([r.lead ? status(r.lead.sid) : null, ...r.others.map((o) => status(o.sid))]);
    return {
      lead: r.lead ? { sid: r.lead.sid, status: lead!, hold: r.lead.hold } : null,
      others: r.others.map((o, i) => ({ sid: o.sid, to: o.to, status: others[i]!, hold: o.hold })),
    };
  }

  /** Calls someone else into the room, from the same caller ID. */
  async addCaller(dialId: string, input: unknown): Promise<RoomStatus> {
    const { to } = z.object({ to: z.string().regex(/^\+\d{8,15}$/, 'type the number to add') }).parse(input);
    const d = this.dialFor(dialId);
    const r = this.roomFor(dialId);
    if (r.others.length >= 5) throw new DomainError('5 people is the most you can add to one call');
    const sid = await this.api().addParticipant(dialId, d.from_e164!, to, `added ${r.others.length + 1}`);
    r.others.push({ sid, to, hold: false });
    return this.room(dialId);
  }

  /** Puts the lead (or someone you added) on hold, or back. */
  async hold(dialId: string, input: unknown): Promise<RoomStatus> {
    const { sid, hold } = z.object({ sid: z.string().regex(/^CA[0-9a-f]{32}$/i), hold: z.boolean() }).parse(input);
    const r = this.roomFor(dialId);
    const who = r.lead?.sid === sid ? r.lead : r.others.find((o) => o.sid === sid);
    if (!who) throw new DomainError("that call isn't in this room");
    const api = this.api();
    r.sid ??= await api.roomSid(dialId);
    if (!r.sid) throw new DomainError('that call has ended', 409);
    await api.hold(r.sid, sid, hold);
    who.hold = hold;
    return this.room(dialId);
  }

  /** Hangs up on someone you added (the lead stays). */
  async drop(dialId: string, input: unknown): Promise<RoomStatus> {
    const { sid } = z.object({ sid: z.string().regex(/^CA[0-9a-f]{32}$/i) }).parse(input);
    const r = this.roomFor(dialId);
    if (!r.others.some((o) => o.sid === sid)) throw new DomainError("that call isn't one you added");
    const api = this.api();
    const st = await api.callStatus(sid).catch((): LegStatus => 'completed');
    if (!legDone(st)) await api.endCall(sid, st !== 'in-progress');
    return this.room(dialId);
  }

  /** You hung up: everyone still in the room, or still being called into it, is hung up too. */
  async endRoom(dialId: string): Promise<{ ok: true }> {
    const r = this.rooms.get(dialId);
    this.rooms.delete(dialId);
    if (!r) return { ok: true };
    const api = this.api();
    const sids = [...(r.lead ? [r.lead.sid] : []), ...r.others.map((o) => o.sid)];
    await Promise.all(sids.map(async (sid) => {
      const st = await api.callStatus(sid).catch((): LegStatus => 'completed');
      if (!legDone(st)) await api.endCall(sid, st !== 'in-progress').catch((e: Error) => this.warn(`twilio hang up ${sid}: ${e.message}`));
    }));
    return { ok: true };
  }

  private ownRead: { at: number; e164s: string[] } | null = null;
  /**
   * The caller ID list when calling from the computer: only the numbers on your Twilio account, not ones you merely
   * verified there (your cell). `checked` false (Twilio isn't set up, or couldn't be asked): the list isn't filtered.
   */
  async callerIds(now = Date.now()): Promise<{ checked: boolean; e164s: string[] }> {
    const c = this.creds();
    if (this.provider() !== 'twilio' || !c) return { checked: false, e164s: [] };
    if (!this.ownRead || now - this.ownRead.at >= 10 * 60_000) {
      try {
        this.ownRead = { at: now, e164s: await new TwilioApi(c, this.fetcher).ownNumbers() };
      } catch (e) {
        this.warn(`Couldn't read your Twilio numbers: ${(e as Error).message}`);
        return { checked: false, e164s: [] };
      }
    }
    return { checked: true, e164s: this.ownRead.e164s };
  }

  private async canCallFrom(c: TwilioCreds, e164: string, now: number): Promise<boolean> {
    const fresh = this.callerIdsRead && now - this.callerIdsRead.at < 10 * 60_000;
    if (fresh && this.callerIdsRead!.ids.has(e164)) return true;
    try {
      // Read again on a miss too: the number may have just been bought or verified.
      this.callerIdsRead = { at: now, ids: await new TwilioApi(c, this.fetcher).callerIds() };
    } catch (e) {
      this.warn(`Couldn't read your Twilio numbers, so the caller ID wasn't checked: ${(e as Error).message}`);
      return true;
    }
    return this.callerIdsRead.ids.has(e164);
  }

  dialEvent(dialId: string, input: unknown) {
    const d = dialEvent(this.db, dialId, DialEvent.parse(input));
    if (d.state === 'ended' || d.state === 'failed') this.kick();
    return d;
  }

  /** Looks up Twilio's record of every ended dial it hasn't confirmed yet (a few tries each). */
  async reconcile(now = nowIso()): Promise<number> {
    const c = this.creds();
    if (!c || this.busy) return 0;
    this.busy = true;
    try {
      const api = new TwilioApi(c, this.fetcher);
      const due = this.db.prepare(
        `SELECT id, provider_call_id FROM phone_dial
         WHERE provider = 'twilio' AND confirmed_by = 'client' AND provider_call_id IS NOT NULL AND state IN ('ended','failed')
           AND record_tries < ? AND requested_at >= datetime(?, '-2 days')
         ORDER BY requested_at LIMIT 50`,
      ).all(RECORD_TRIES, now) as { id: string; provider_call_id: string }[];
      let done = 0;
      for (const d of due) {
        const rec = await api.callRecord(d.provider_call_id);
        applyRecord(this.db, d.id, rec, now);
        if (rec?.final) done++;
      }
      return done;
    } finally {
      this.busy = false;
    }
  }

  private api(): TwilioApi {
    const c = this.creds();
    if (!c) throw new DomainError('save your Twilio Account SID and API key first (Settings → Calling)');
    return new TwilioApi(c, this.fetcher);
  }

  /** New number: the numbers Twilio has free in an area code, and what one costs a month (null when Twilio doesn't say). */
  /** Numbers Twilio has free in an area code, or within `miles` of a point (New number → Near a town). */
  async availableNumbers(where: string | { lat: number; lng: number; miles: number }): Promise<{ numbers: AvailableNumber[]; monthly_price: number | null }> {
    const api = this.api();
    const [numbers, price] = await Promise.all([
      typeof where === 'string' ? api.availableNumbers(where) : api.availableNumbersNear(where, where.miles),
      // The price is only shown; a lookup that fails doesn't stop you buying.
      api.localNumberPrice().catch((e: Error) => { this.warn(`twilio number price: ${e.message}`); return null; }),
    ]);
    return { numbers, monthly_price: price };
  }

  /**
   * Buys the number you picked, makes calls to it ring here (your "incoming" TwiML Bin), and retires the caller ID it
   * replaces as burned (a Twilio one is released in 14 days).
   */
  async buyNumber(input: unknown) {
    const b = BuyInput.parse(input);
    const api = this.api();
    if (this.db.prepare('SELECT 1 FROM caller_number WHERE e164 = ?').get(b.e164)) throw new DomainError('that number is already listed', 409);
    const bought = await api.buyNumber(b.e164, loadPhoneSettings(this.db).incoming_url, b.label || 'LanceroCRM');
    this.callerIdsRead = null;
    this.ownRead = null; // the caller ID list shows it at once
    return addBoughtNumber(this.db, { e164: bought.e164, sid: bought.sid, label: b.label || null }, b.replaces_number_id ?? null);
  }

  /** Gives back the numbers whose 14 days are up. Each one released is noted; one that fails is tried again later. */
  async releaseDue(now = nowIso()): Promise<number> {
    const due = numbersToRelease(this.db, now);
    if (!due.length || !this.creds()) return 0;
    const api = this.api();
    let n = 0;
    for (const d of due) {
      try {
        await api.releaseNumber(d.provider_number_id);
        markReleased(this.db, d.id, now);
        n++;
      } catch (e) {
        this.warn(`releasing ${d.e164} to twilio: ${(e as Error).message}`);
      }
    }
    return n;
  }

  // ---------- calls to your numbers ----------

  /** Asks Twilio for calls to your numbers (and their voicemails) since it last looked. Nothing to do before Twilio is set up. */
  async checkCallsIn(now = Date.now()): Promise<number> {
    const c = this.creds();
    if (!c || this.checkingIn) return 0;
    this.checkingIn = true;
    try {
      return await findCallsIn(this.db, new TwilioApi(c, this.fetcher), now);
    } finally {
      this.checkingIn = false;
    }
  }

  /** A voicemail's sound (MP3), fetched from Twilio with your key. */
  async voicemailAudio(id: string): Promise<Buffer> {
    return this.api().recordingAudio(recordingOf(this.db, id));
  }

  /**
   * You hung up on someone who called you: ends their side of the call too. Otherwise Twilio carries on with the
   * "incoming" Bin and reads them your voicemail greeting.
   */
  /**
   * Why a call ended before anyone answered: how Twilio's call to the lead ended. "busy" or "failed" at 0 seconds,
   * right away, is almost always their phone company refusing your caller ID (Twilio can't tell a real busy line apart).
   */
  async whyEnded(input: unknown): Promise<{ lead_status: string | null; seconds: number | null; error_code: string | null }> {
    const { call_sid } = z.object({ call_sid: z.string().regex(/^CA[0-9a-f]{32}$/i, 'not a Twilio call id') }).parse(input);
    const api = this.api();
    const leg = (await api.childCalls(call_sid)).sort((a, b) => (Date.parse(b.start_time ?? '') || 0) - (Date.parse(a.start_time ?? '') || 0))[0];
    // A "failed" leg may be Twilio refusing it (like 10004, your account's call limit), which only its error log says.
    const alert = leg?.status === 'failed' ? (await api.alerts()).find((a) => a.call_sid === leg.sid || a.call_sid === call_sid) : undefined;
    return { lead_status: leg?.status ?? null, seconds: leg?.duration != null ? Number(leg.duration) : null, error_code: alert?.code || null };
  }

  /** Your recorded voicemail greeting (a WAV file): put on your Twilio account, then played by the incoming Bin. */
  async saveGreeting(wav: Buffer): Promise<PhoneStatus> {
    if (wav.length < 1000 || wav.length > 8 * 1024 * 1024 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
      throw new DomainError('send a WAV recording, under 8 MB');
    }
    const url = await this.api().uploadGreeting(new Uint8Array(wav));
    return this.saveSettings({ greeting_url: url });
  }

  /** Which of your numbers someone ringing the CRM called, with its label, for the call bar. */
  async incomingTo(input: unknown): Promise<{ to_e164: string | null; label: string | null }> {
    const { call_sid } = z.object({ call_sid: z.string().regex(/^CA[0-9a-f]{32}$/i, 'not a Twilio call id') }).parse(input);
    const to = await this.api().calledNumber(call_sid);
    const row = to ? (this.db.prepare('SELECT label FROM caller_number WHERE e164 = ?').get(to) as { label: string | null } | undefined) : undefined;
    return { to_e164: to, label: row?.label ?? null };
  }

  async endIncoming(input: unknown): Promise<{ ok: true }> {
    const { call_sid } = z.object({ call_sid: z.string().regex(/^CA[0-9a-f]{32}$/i, 'not a Twilio call id') }).parse(input);
    const api = this.api();
    await api.endCall(await api.parentOf(call_sid), false);
    return { ok: true };
  }

  private async tickIn() {
    try {
      await this.checkCallsIn();
    } catch (e) {
      this.warn(`twilio calls in: ${(e as Error).message}`);
    }
  }

  private async tick() {
    try {
      await this.reconcile();
    } catch (e) {
      this.warn(`twilio call records: ${(e as Error).message}`);
    }
    try {
      await this.releaseDue();
    } catch (e) {
      this.warn(`twilio number release: ${(e as Error).message}`);
    }
  }

  /** Looks for records a few seconds from now (Twilio takes a moment after a call ends). */
  kick(delayMs = 8_000) {
    if (this.soon || !this.timer) return;
    this.soon = setTimeout(() => {
      this.soon = null;
      void this.tick();
    }, delayMs);
    this.soon.unref();
  }

  start() {
    this.timer = setInterval(() => void this.tick(), 3 * 60_000);
    this.timer.unref();
    this.inTimer = setInterval(() => void this.tickIn(), 60_000);
    this.inTimer.unref();
    this.kick(20_000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.inTimer) clearInterval(this.inTimer);
    this.inTimer = null;
    if (this.soon) clearTimeout(this.soon);
    this.timer = this.soon = null;
  }
}
