import type { DB } from '../db/connection.js';
import { DomainError } from '../core/errors.js';
import { LEAD_NAME } from '../db/sql.js';
import { nowIso, uuidv7 } from '../ids.js';
import type { TwilioApi, TwilioCall, TwilioRecording } from './twilio.js';
import * as z from 'zod/v4';
import { getSetting, setSetting } from '../core/settings.js';
import type { BlockedNumber, CallIn, CallInResult } from '../../shared/phone.js';

// Calls to your Twilio numbers: someone calling back. The "incoming" TwiML Bin rings the CRM and, when nobody answers,
// takes a voicemail (shared/phone.ts `twimlBins`). Nothing reaches this computer from outside: the Phone's timer asks
// Twilio for the calls that came in (`findCallsIn`) and keeps one row each in `call_in`. The lead is whichever has the
// caller's number (the lead_number view; when several do, the one you called last, else the newest), worked out each time it's read.

/** A voicemail this short is someone hanging up at the beep. */
const SHORTEST_VOICEMAIL = 2;
/** Twilio takes a moment to finish a recording after the call ends. */
const SETTLE_MS = 20_000;
const FINAL = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);

export interface CallInRead {
  result: CallInResult;
  talk_seconds: number | null;
  recording_id: string | null;
  voicemail_seconds: number | null;
}

/**
 * How a call in went, from the caller's call, the leg that rang the CRM, and what was recorded. Null while it isn't
 * settled (still on, or a recording still being made), so it's read again next time.
 */
export function readCallIn(parent: TwilioCall, children: TwilioCall[], recordings: TwilioRecording[], now = Date.now()): CallInRead | null {
  if (!FINAL.has(parent.status)) return null;
  if (parent.end_time && now - Date.parse(parent.end_time) < SETTLE_MS) return null;
  if (recordings.some((r) => r.status === 'processing' || r.status === 'in-progress')) return null;
  const rec = recordings
    .filter((r) => r.status === 'completed' && Number(r.duration ?? 0) >= SHORTEST_VOICEMAIL)
    .sort((a, b) => Number(b.duration) - Number(a.duration))[0];
  const answered = children.find((c) => c.status === 'completed' && Number(c.duration ?? 0) > 0);
  const talk = answered ? Number(answered.duration) : null;
  return {
    result: rec ? 'voicemail' : answered ? 'answered' : 'missed',
    talk_seconds: talk,
    recording_id: rec?.sid ?? null,
    voicemail_seconds: rec ? Number(rec.duration) : null,
  };
}

const iso = (t: string | null | undefined) => (t && !Number.isNaN(Date.parse(t)) ? new Date(Date.parse(t)).toISOString() : null);

/** Keeps a call in. One already kept is left as it is. */
export function saveCallIn(db: DB, call: TwilioCall, read: CallInRead, now = nowIso()): boolean {
  const r = db.prepare(
    `INSERT INTO call_in (id, provider_call_id, from_e164, to_e164, started_at, ended_at, result, talk_seconds, recording_id, voicemail_seconds, found_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (provider_call_id) DO NOTHING`,
  ).run(
    uuidv7(), call.sid, call.from ?? '', call.to ?? null, iso(call.start_time) ?? now, iso(call.end_time),
    read.result, read.talk_seconds, read.recording_id, read.voicemail_seconds, now,
  );
  return r.changes > 0;
}

/**
 * Asks Twilio for calls to your numbers in the last two days and keeps the new ones that have settled. Returns how
 * many it kept.
 */
export async function findCallsIn(db: DB, api: TwilioApi, now = Date.now()): Promise<number> {
  const since = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
  const calls = await api.callsIn(since);
  if (!calls.length) return 0;
  const known = new Set(
    (db.prepare(`SELECT provider_call_id FROM call_in WHERE started_at >= ?`).all(`${since}T00:00:00.000Z`) as { provider_call_id: string }[]).map((r) => r.provider_call_id),
  );
  let kept = 0;
  for (const c of calls) {
    if (known.has(c.sid) || !FINAL.has(c.status)) continue;
    const [children, recordings] = await Promise.all([api.childCalls(c.sid), api.recordings(c.sid)]);
    const read = readCallIn(c, children, recordings, now);
    if (read && saveCallIn(db, c, read, new Date(now).toISOString())) kept++;
  }
  return kept;
}

/** The setting that holds the numbers you blocked (`BlockedNumber[]`). */
const BLOCKED = 'blocked_numbers';

export const blockedNumbers = (db: DB): BlockedNumber[] => getSetting<BlockedNumber[]>(db, BLOCKED) ?? [];

const Block = z.object({ e164: z.string().regex(/^\+\d{8,15}$/, 'not a phone number'), note: z.string().trim().max(200).nullish() });

/** Blocks a number (again: keeps the first time, takes a new note). */
export function blockNumber(db: DB, input: unknown, now = nowIso()): BlockedNumber[] {
  const b = Block.parse(input);
  const list = blockedNumbers(db);
  const was = list.find((x) => x.e164 === b.e164);
  const next = [...list.filter((x) => x.e164 !== b.e164), { e164: b.e164, at: was?.at ?? now, note: b.note ?? was?.note ?? null }];
  setSetting(db, BLOCKED, next);
  return next;
}

export function unblockNumber(db: DB, e164: string): BlockedNumber[] {
  const next = blockedNumbers(db).filter((x) => x.e164 !== e164);
  setSetting(db, BLOCKED, next);
  return next;
}

const SELECT = `
  SELECT ci.id, ci.from_e164, ci.to_e164, cn.label to_label, ci.started_at, ci.result, ci.talk_seconds, ci.voicemail_seconds,
         ci.transcript, ci.seen_at, l.id lead_id, CASE WHEN l.id IS NULL THEN NULL ELSE ${LEAD_NAME} END lead_name,
         EXISTS (SELECT 1 FROM app_setting s, json_each(s.value_json) j
                 WHERE s.key = '${BLOCKED}' AND json_extract(j.value, '$.e164') = ci.from_e164) blocked
  FROM call_in ci
  LEFT JOIN lead l ON l.id = (
    SELECT n.lead_id FROM lead_number n WHERE n.e164 = ci.from_e164
    ORDER BY (SELECT max(c.requested_at) FROM call c WHERE c.lead_id = n.lead_id) DESC NULLS LAST, n.lead_id DESC LIMIT 1)
  LEFT JOIN caller_number cn ON cn.e164 = ci.to_e164`;

/** Calls in from any of a lead's numbers, newest first. */
export function callsInForLead(db: DB, leadId: string): CallIn[] {
  return db.prepare(`${SELECT} WHERE ci.from_e164 IN (SELECT e164 FROM lead_number WHERE lead_id = ?) ORDER BY ci.started_at DESC`).all(leadId) as CallIn[];
}

/** Calls in between two times (Call history's day), newest first. */
export function callsInBetween(db: DB, from: string, to: string): CallIn[] {
  return db.prepare(`${SELECT} WHERE ci.started_at >= ? AND ci.started_at < ? ORDER BY ci.started_at DESC`).all(from, to) as CallIn[];
}

/** Missed calls and voicemails of the last week you haven't opened or dismissed yet, oldest first: the alerts. */
export function unseenCallsIn(db: DB, now = nowIso()): CallIn[] {
  return db.prepare(
    `${SELECT} WHERE ci.seen_at IS NULL AND ci.result != 'answered' AND NOT blocked AND ci.started_at >= datetime(?, '-7 days') ORDER BY ci.started_at`,
  ).all(now) as CallIn[];
}

export function markCallInSeen(db: DB, id: string, now = nowIso()) {
  db.prepare('UPDATE call_in SET seen_at = coalesce(seen_at, ?) WHERE id = ?').run(now, id);
}

/** The voicemail written out (by the AI on this computer). */
export function setTranscript(db: DB, id: string, text: string) {
  const r = db.prepare('UPDATE call_in SET transcript = ? WHERE id = ? AND recording_id IS NOT NULL').run(text.trim() || null, id);
  if (!r.changes) throw new DomainError('no such voicemail', 404);
}

/** The Twilio recording behind a voicemail. */
export function recordingOf(db: DB, id: string): string {
  const r = db.prepare('SELECT recording_id FROM call_in WHERE id = ?').get(id) as { recording_id: string | null } | undefined;
  if (!r?.recording_id) throw new DomainError('no such voicemail', 404);
  return r.recording_id;
}
