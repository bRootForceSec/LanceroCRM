import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as z from 'zod/v4';
import type { DB } from '../db/connection.js';
import { DomainError } from '../core/errors.js';
import { phoneDiagnostics, type Phone } from '../domain/phone.js';
import { keepNumber } from '../domain/numbers.js';
import { blockedNumbers, blockNumber, callsInBetween, markCallInSeen, setTranscript, unblockNumber, unseenCallsIn } from '../domain/callsIn.js';
import { searchTowns } from '../domain/towns.js';
import { recordingPath, saveRecording, setRecordingTranscript } from '../domain/recordings.js';

// Calling from the computer (domain/phone.ts): your Twilio keys and TwiML App, the browser phone's token, each dial
// placed and what happened on it, and Diagnostics. Nothing here is reachable from outside: Twilio is only ever
// called out to, never in.

export function registerPhoneRoutes(app: FastifyInstance, deps: { db: DB; phone: Phone; recordingsDir: string }) {
  const { db, phone, recordingsDir } = deps;
  const idParam = z.object({ id: z.string().max(64) });

  app.get('/api/phone', async () => phone.status());
  app.put('/api/phone/keys', async (req) => phone.saveKeys(req.body));
  app.delete('/api/phone/keys', async () => phone.clearKeys());
  app.put('/api/phone/settings', async (req) => phone.saveSettings(req.body));
  // Your own voicemail greeting: a WAV the browser made from your recording (sent as plain bytes).
  app.post('/api/phone/greeting', async (req) => {
    if (!Buffer.isBuffer(req.body)) throw new DomainError('send the recording as a file');
    return phone.saveGreeting(req.body);
  });
  app.post('/api/phone/check', async () => phone.check());

  /** `fresh`: the Calling screen just opened, so any dial left open from before has ended. */
  app.post('/api/phone/token', async (req) => {
    const b = z.object({ fresh: z.boolean().default(false) }).parse(req.body ?? {});
    return phone.token(b.fresh);
  });

  app.post('/api/phone/dials', async (req) => phone.startDial(req.body));
  app.get('/api/phone/balance', async () => phone.balance());
  app.get('/api/phone/caller-ids', async () => phone.callerIds());
  app.post('/api/phone/dials/:id/events', async (req) => phone.dialEvent(idParam.parse(req.params).id, req.body));

  // 3-way calls: the room for a dial (calling the lead into it, who's in it, adding someone, hold, dropping, hanging up).
  app.post('/api/phone/dials/:id/lead', async (req) => phone.callLead(idParam.parse(req.params).id, req.body));
  app.get('/api/phone/dials/:id/room', async (req) => phone.room(idParam.parse(req.params).id));
  app.get('/api/phone/why-ended', async (req) => phone.whyEnded(req.query));
  app.post('/api/phone/dials/:id/room/add', async (req) => phone.addCaller(idParam.parse(req.params).id, req.body));
  app.post('/api/phone/dials/:id/room/hold', async (req) => phone.hold(idParam.parse(req.params).id, req.body));
  app.post('/api/phone/dials/:id/room/drop', async (req) => phone.drop(idParam.parse(req.params).id, req.body));
  // A call recorded on this computer (Settings → Calling, "Record calls"): the file (plain bytes, its length in seconds
  // in x-seconds), playing it back, and the AI's text of it.
  app.post('/api/phone/dials/:id/recording', async (req) => {
    if (!Buffer.isBuffer(req.body)) throw new DomainError('send the recording as a file');
    const seconds = z.coerce.number().min(0).max(86_400).nullable().catch(null).parse(req.headers['x-seconds'] ?? null);
    return saveRecording(db, recordingsDir, idParam.parse(req.params).id, req.body, seconds);
  });
  app.get('/api/phone/dials/:id/recording', async (req, reply) => {
    const file = recordingPath(db, recordingsDir, idParam.parse(req.params).id);
    return sendAudio(req, reply, fs.readFileSync(file), 'audio/webm');
  });
  app.put('/api/phone/dials/:id/transcript', async (req) => {
    const b = z.object({ text: z.string().max(200_000) }).parse(req.body);
    setRecordingTranscript(db, idParam.parse(req.params).id, b.text);
    return { ok: true };
  });
  app.post('/api/phone/dials/:id/room/end', async (req) => phone.endRoom(idParam.parse(req.params).id));

  // New number: what Twilio has in an area code, and buying the one you picked.
  app.get('/api/phone/numbers/available', async (req) => {
    const q = z.union([
      z.object({ area_code: z.string().regex(/^\d{3}$/, 'type a 3-digit area code') }),
      z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180), miles: z.coerce.number().int().min(1).max(500, "Twilio searches up to 500 miles from a town") }),
    ]).parse(req.query);
    return phone.availableNumbers('area_code' in q ? q.area_code : q);
  });
  // Towns to search near, as you type (spelling forgiven).
  app.get('/api/phone/towns', async (req) => searchTowns(db, z.object({ q: z.string().max(80) }).parse(req.query).q));
  app.post('/api/phone/numbers', async (req) => phone.buyNumber(req.body));
  app.post('/api/phone/numbers/:id/keep', async (req) => {
    keepNumber(db, idParam.parse(req.params).id);
    return { ok: true };
  });

  // Calls to your numbers: answered, missed, voicemails (read from Twilio every minute), and hanging up on one.
  app.post('/api/phone/incoming/end', async (req) => phone.endIncoming(req.body));
  app.get('/api/phone/incoming/to', async (req) => phone.incomingTo(req.query));
  app.get('/api/phone/calls-in', async (req) => {
    const q = z.object({ from: z.string().max(40), to: z.string().max(40) }).parse(req.query);
    return callsInBetween(db, q.from, q.to);
  });
  app.get('/api/phone/calls-in/unseen', async () => unseenCallsIn(db));
  app.get('/api/phone/blocked', async () => blockedNumbers(db));
  app.post('/api/phone/blocked', async (req) => blockNumber(db, req.body));
  app.delete('/api/phone/blocked/:e164', async (req) => unblockNumber(db, z.object({ e164: z.string().max(20) }).parse(req.params).e164));
  app.post('/api/phone/calls-in/check', async () => ({ found: await phone.checkCallsIn() }));
  app.post('/api/phone/calls-in/:id/seen', async (req) => {
    markCallInSeen(db, idParam.parse(req.params).id);
    return { ok: true };
  });
  app.put('/api/phone/calls-in/:id/transcript', async (req) => {
    const b = z.object({ text: z.string().max(5000) }).parse(req.body);
    setTranscript(db, idParam.parse(req.params).id, b.text);
    return { ok: true };
  });
  app.get('/api/phone/calls-in/:id/audio', async (req, reply) => {
    const audio = await phone.voicemailAudio(idParam.parse(req.params).id);
    return sendAudio(req, reply, audio, 'audio/mpeg');
  });

  app.get('/api/phone/diagnostics', async () => ({ dials: phoneDiagnostics(db) }));
  app.post('/api/phone/reconcile', async () => ({ confirmed: await phone.reconcile() }));
}

/** Audio that answers byte ranges: without them the browser's player can't seek or skip. */
function sendAudio(req: FastifyRequest, reply: FastifyReply, body: Buffer, type: string) {
  reply.type(type).header('accept-ranges', 'bytes').header('cache-control', 'private, max-age=86400');
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (!m || (!m[1] && !m[2])) return reply.send(body);
  const size = body.length;
  // "bytes=-500" is the last 500 bytes.
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || start > end) return reply.code(416).header('content-range', `bytes */${size}`).send();
  return reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`).send(body.subarray(start, end + 1));
}
