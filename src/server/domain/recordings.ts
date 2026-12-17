import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/connection.js';
import { DomainError } from '../core/errors.js';
import type { CallRecording } from '../../shared/phone.js';
import { loadPhoneSettings } from './phone.js';

// Calls recorded on this computer (Settings → Calling, "Record calls"). The browser records both sides of a dial once
// the lead answers (you on the left, the lead on the right) and sends the file here when the call ends. It's kept in
// the data folder's recordings/, one file per dial, and never goes to Twilio. The AI on this computer writes it out
// (src/web/transcribe.ts) and the text is saved with the dial. A dial is joined to its call when you save the outcome,
// so the lead's calls show their recordings.

/** WebM (what Chrome and the desktop app record) or Ogg. */
const isAudio = (b: Buffer) => b.length >= 4 && (b.readUInt32BE(0) === 0x1a45dfa3 || b.toString('ascii', 0, 4) === 'OggS');

export function saveRecording(db: DB, dir: string, dialId: string, audio: Buffer, seconds: number | null) {
  if (!loadPhoneSettings(db).record_calls) throw new DomainError('Recording is off. Tick the box under "Record calls" in Settings → Calling first.');
  const d = db.prepare('SELECT id FROM phone_dial WHERE id = ?').get(dialId) as { id: string } | undefined;
  if (!d) throw new DomainError('dial not found', 404);
  if (audio.length < 200 || !isAudio(audio)) throw new DomainError('send the recording as a WebM or Ogg file');
  const name = `${d.id}.webm`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `${name}.part`);
  fs.writeFileSync(tmp, audio, { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, name));
  db.prepare('UPDATE phone_dial SET recording_file = ?, recording_seconds = ?, transcript = NULL WHERE id = ?')
    .run(name, seconds == null ? null : Math.max(0, Math.round(seconds)), d.id);
  return { ok: true };
}

/** Where a dial's recording is on disk. */
export function recordingPath(db: DB, dir: string, dialId: string): string {
  const r = db.prepare('SELECT recording_file FROM phone_dial WHERE id = ?').get(dialId) as { recording_file: string | null } | undefined;
  const file = r?.recording_file ? path.join(dir, path.basename(r.recording_file)) : null;
  if (!file || !fs.existsSync(file)) throw new DomainError('no recording for this call', 404);
  return file;
}

/** The recording written out (by the AI on this computer). */
export function setRecordingTranscript(db: DB, dialId: string, text: string) {
  const r = db.prepare('UPDATE phone_dial SET transcript = ? WHERE id = ? AND recording_file IS NOT NULL').run(text.trim() || null, dialId);
  if (!r.changes) throw new DomainError('no recording for this call', 404);
}

/** The recordings on a lead's calls, by call id, oldest dial first. */
export function recordingsForLead(db: DB, leadId: string): Map<string, CallRecording[]> {
  const rows = db.prepare(
    `SELECT call_id, id dial_id, recording_seconds seconds, transcript FROM phone_dial
     WHERE lead_id = ? AND call_id IS NOT NULL AND recording_file IS NOT NULL ORDER BY requested_at`,
  ).all(leadId) as (CallRecording & { call_id: string })[];
  const out = new Map<string, CallRecording[]>();
  for (const { call_id, ...r } of rows) out.set(call_id, [...(out.get(call_id) ?? []), r]);
  return out;
}
