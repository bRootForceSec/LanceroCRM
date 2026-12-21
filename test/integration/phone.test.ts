import { describe, it, expect, beforeEach } from 'vitest';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { tempConfig, sampleCsv } from '../helpers.js';
import { openDatabase, type DB } from '../../src/server/db/connection.js';
import { parseSpreadsheet } from '../../src/server/domain/spreadsheet.js';
import { suggestMapping } from '../../src/server/domain/mapping.js';
import { commitImport } from '../../src/server/domain/importer.js';
import { logManualCall, voidCall } from '../../src/server/domain/calls.js';
import { Phone, phoneDiagnostics } from '../../src/server/domain/phone.js';
import { readCallRecord, voiceToken } from '../../src/server/domain/twilio.js';
import type { Fetch } from '../../src/server/domain/googleCalendar.js';
import { Secrets } from '../../src/server/ai/settings.js';
import { buildApp } from '../../src/server/http/app.js';
import { uuidv7 } from '../../src/server/ids.js';

const TOKEN = 'test-token-0123456789abcdef0123456789abcdef';
const auth = { host: '127.0.0.1:5170', cookie: `mpcrm_session=${TOKEN}` };
const write = { ...auth, origin: 'http://127.0.0.1:5170' };
const AC = `AC${'a'.repeat(32)}`;
const SK = `SK${'b'.repeat(32)}`;
const AP = `AP${'c'.repeat(32)}`;
const SECRET = 'the-api-key-secret-0123456789';
const OUT = 'https://handler.twilio.com/twiml/EHout';
const OUT3 = 'https://handler.twilio.com/twiml/EHout3';
const IN = 'https://handler.twilio.com/twiml/EHin';
const sid = (n: number) => `CA${String(n).padStart(32, '0')}`;
const key = () => `k-${uuidv7()}`;

let db: DB;
let dataDir: string;
let secrets: Secrets;
let phone: Phone;
let jane: string;
let janePhone: string;
let num: string;
let twilio: FakeTwilio;

/** Twilio's Calls API, just enough: a parent call per CallSid and the child leg its Dial made. */
class FakeTwilio {
  calls = new Map<string, { parent: Record<string, unknown>; children: Record<string, unknown>[] }>();
  seen: { url: string; auth: string | undefined; method: string; body?: string }[] = [];
  owned = new Map<string, string>();
  /** Numbers already on the account, and caller IDs verified with Twilio. */
  mine = ['+16145550199'];
  verified: string[] = [];
  /** The TwiML App's Request URL, and Twilio's Debugger errors. */
  appUrl: string | null = 'https://handler.twilio.com/twiml/EHout';
  alerts: Record<string, string>[] = [];
  /** Each Request URL the CRM set on the TwiML App. */
  pointed: string[] = [];
  bought = 0;
  /** 3-way rooms by name: who was called in, and who's on hold. */
  rooms = new Map<string, { sids: string[]; hold: Set<string> }>();
  legs = 0;
  fetch: Fetch = async (url, init) => {
    this.seen.push({ url, auth: init?.headers?.authorization, method: init?.method ?? 'GET', body: init?.body });
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    const none = { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    if (url.startsWith('https://api.twilio.com/') && init?.headers?.authorization !== `Basic ${Buffer.from(`${SK}:${SECRET}`).toString('base64')}`) {
      const body = { code: 20003, message: 'Authenticate', status: 401 };
      return { ok: false, status: 401, json: async () => body, text: async () => JSON.stringify(body) };
    }
    const join = /\/Conferences\/([^/]+)\/Participants\.json$/.exec(url);
    if (join && init?.method === 'POST') {
      const name = decodeURIComponent(join[1]!);
      const room = this.rooms.get(name) ?? { sids: [], hold: new Set<string>() };
      this.rooms.set(name, room);
      const leg = sid(900 + ++this.legs);
      room.sids.push(leg);
      this.calls.set(leg, { parent: { sid: leg, status: 'ringing', direction: 'outbound-api', start_time: t(0), end_time: null, duration: null }, children: [] });
      return ok({ call_sid: leg });
    }
    const conf = /\/Conferences\.json\?FriendlyName=([^&]+)&Status=in-progress/.exec(url);
    if (conf) return ok({ conferences: this.rooms.has(decodeURIComponent(conf[1]!)) ? [{ sid: `CF${'d'.repeat(32)}` }] : [] });
    const hold = /\/Conferences\/(CF\w+)\/Participants\/(CA\w+)\.json$/.exec(url);
    if (hold && init?.method === 'POST') {
      const room = [...this.rooms.values()].find((r) => r.sids.includes(hold[2]!));
      if (!room) return none;
      if (new URLSearchParams(init.body ?? '').get('Hold') === 'true') room.hold.add(hold[2]!);
      else room.hold.delete(hold[2]!);
      return ok({});
    }
    const end = /\/Calls\/(CA\w+)\.json$/.exec(url);
    if (end && init?.method === 'POST') {
      const c = this.calls.get(end[1]!);
      if (!c) return none;
      c.parent.status = new URLSearchParams(init.body ?? '').get('Status');
      return ok(c.parent);
    }
    const m = /\/Calls\/(CA\w+)\.json$/.exec(url);
    if (m) return this.calls.has(m[1]!) ? ok(this.calls.get(m[1]!)!.parent) : none;
    const p = /ParentCallSid=(CA\w+)/.exec(url);
    if (p) return ok({ calls: this.calls.get(p[1]!)?.children ?? [] });
    // Like Twilio: a Standard API key can't read the account resource itself.
    if (url.endsWith('/IncomingPhoneNumbers.json?PageSize=1000')) return ok({ incoming_phone_numbers: [...this.mine, ...this.owned.values()].map((phone_number) => ({ phone_number })) });
    if (url.endsWith('/OutgoingCallerIds.json?PageSize=1000')) return ok({ outgoing_caller_ids: this.verified.map((phone_number) => ({ phone_number })) });
    if (url.endsWith(`/Accounts/${AC}.json`)) return { ok: false, status: 401, json: async () => ({ code: 20003, message: 'Authenticate' }), text: async () => '' };
    if (url.endsWith(`/Accounts/${AC}/Calls.json?PageSize=1`)) return ok({ calls: [] });
    if (url.endsWith(`/Applications/${AP}.json`) && init?.method === 'POST') {
      const p = new URLSearchParams(init.body ?? '');
      this.appUrl = p.get('VoiceUrl');
      this.pointed.push(this.appUrl!);
      return ok({ friendly_name: 'CRM calls', voice_url: this.appUrl });
    }
    if (url.endsWith(`/Applications/${AP}.json`)) return ok({ friendly_name: 'CRM calls', voice_url: this.appUrl });
    if (url.startsWith('https://monitor.twilio.com/v1/Alerts')) return ok({ alerts: this.alerts });
    if (url.includes('/AvailablePhoneNumbers/US/Local.json?NearLatLong=41.6071,-86.7217&Distance=25')) {
      return ok({ available_phone_numbers: [
        { phone_number: '+12195550402', locality: 'Michigan City', region: 'IN', latitude: '41.7075', longitude: '-86.8950' },
        { phone_number: '+12195550401', locality: 'La Porte', region: 'IN', latitude: '41.6100', longitude: '-86.7225' },
      ] });
    }
    if (url.includes('/AvailablePhoneNumbers/US/Local.json?AreaCode=614')) {
      return ok({ available_phone_numbers: [
        { phone_number: '+16145550303', locality: null, region: 'OH', rate_center: 'WORTHINGTN' },
        { phone_number: '+16145550302', locality: 'Columbus', region: 'OH', rate_center: 'COLUMBUS' },
        { phone_number: '+16145550301', locality: '', region: 'OH', rate_center: 'COLUMBUS' },
        { phone_number: '+16145550304', region: 'OH' },
      ] });
    }
    if (url.endsWith(`/Accounts/${AC}/Balance.json`)) return ok({ account_sid: AC, balance: '12.34', currency: 'USD' });
    if (url === 'https://pricing.twilio.com/v1/PhoneNumbers/Countries/US') return ok({ phone_number_prices: [{ number_type: 'local', current_price: '1.15' }] });
    if (url.endsWith('/IncomingPhoneNumbers.json') && init?.method === 'POST') {
      const p = new URLSearchParams(init.body ?? '');
      const sid = `PN${String(++this.bought).padStart(32, '0')}`;
      this.owned.set(sid, p.get('PhoneNumber')!);
      return { ok: true, status: 201, json: async () => ({ sid, phone_number: p.get('PhoneNumber') }), text: async () => '' };
    }
    const del = /\/IncomingPhoneNumbers\/(PN\w+)\.json$/.exec(url);
    if (del && init?.method === 'DELETE') {
      this.owned.delete(del[1]!);
      return { ok: true, status: 204, json: async () => null, text: async () => '' };
    }
    return none;
  };
}

const t = (s: number) => new Date(Date.parse('2026-11-20T15:00:00Z') + s * 1000).toUTCString();

beforeEach(async () => {
  const c = tempConfig();
  dataDir = c.dataDir;
  db = openDatabase(c.dbFile);
  const parsed = await parseSpreadsheet(sampleCsv(), 'a.csv');
  const sheet = parsed.sheets[0]!;
  commitImport(db, parsed, sheet, suggestMapping(sheet.headers), { name: 'b1' });
  const j = db.prepare("SELECT id, phone_e164 FROM lead WHERE first_name = 'Jane'").get() as { id: string; phone_e164: string };
  jane = j.id;
  janePhone = j.phone_e164;
  num = uuidv7();
  db.prepare("INSERT INTO caller_number (id, e164, label, created_at) VALUES (?, '+16145550199', 'Line A', ?)").run(num, new Date().toISOString());
  secrets = Secrets.inDataDir(dataDir);
  twilio = new FakeTwilio();
  phone = new Phone(db, secrets, twilio.fetch);
});

const setUpTwilio = async () => {
  phone.saveKeys({ account_sid: AC, api_key_sid: SK, api_key_secret: SECRET });
  await phone.saveSettings({ twiml_app_sid: AP });
};

describe('calling from the computer', () => {
  it('uses the fake phone until the Twilio keys and TwiML App are saved, and says what is missing', async () => {
    expect(phone.status()).toMatchObject({ provider: 'fake', missing: ['your Twilio Account SID and API key', 'the SID of your TwiML App'] });
    expect(phone.token(false)).toEqual({ provider: 'fake', identity: 'crm', three_way: false });
    phone.saveKeys({ account_sid: AC, api_key_sid: SK, api_key_secret: SECRET });
    expect(phone.status()).toMatchObject({ provider: 'fake', missing: ['the SID of your TwiML App'] });
    await phone.saveSettings({ twiml_app_sid: AP });
    const s = phone.status();
    expect(s).toMatchObject({ provider: 'twilio', missing: [], saved: { twilio_account_sid: true, twilio_api_key_sid: true, twilio_api_key_secret: true } });
    expect(JSON.stringify(s)).not.toContain(SECRET);
    expect(s.twiml.incoming).toContain('<Client>crm</Client>');
    // The keys are in the 0600 secrets file, not the database.
    expect(JSON.stringify(db.prepare('SELECT * FROM app_setting').all())).not.toContain(SECRET);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dataDir, 'secrets.json')).mode & 0o777).toBe(0o600);
    expect(() => phone.saveKeys({ account_sid: 'nope', api_key_sid: SK, api_key_secret: SECRET })).toThrow();
  });

  it('signs a Twilio Voice token with the API key: outgoing through the TwiML App, incoming to the identity', () => {
    const now = Date.parse('2026-11-20T15:00:00Z');
    const { token, expires_at } = voiceToken({ account_sid: AC, api_key_sid: SK, api_key_secret: SECRET }, AP, 'crm', now);
    const [h, p, sig] = token.split('.');
    expect(createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')).toBe(sig);
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' });
    const body = JSON.parse(Buffer.from(p!, 'base64url').toString());
    expect(body).toMatchObject({ iss: SK, sub: AC, iat: now / 1000 - 60, exp: now / 1000 + 3600, grants: { identity: 'crm', voice: { incoming: { allow: true }, outgoing: { application_sid: AP } } } });
    expect(body.nbf).toBeUndefined(); // a clock a little ahead of Twilio's still signs in
    expect(expires_at).toBe('2026-11-20T16:00:00.000Z');
  });

  it('places as many dials as you like, back to back, and only to the lead\'s own numbers', async () => {
    const a = await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: 'dial-key-1' });
    const b = await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: 'dial-key-2' });
    expect(a).toMatchObject({ provider: 'fake', from_e164: '+16145550199', duplicate: false });
    expect(b.dial_id).not.toBe(a.dial_id);
    expect(await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: 'dial-key-1' })).toMatchObject({ dial_id: a.dial_id, duplicate: true });
    await expect(phone.startDial({ lead_id: jane, to_e164: '+13125550000', idempotency_key: key() })).rejects.toThrow(/this lead's numbers/);
    // Twilio needs a caller ID; the fake phone doesn't.
    expect((await phone.startDial({ lead_id: jane, to_e164: janePhone, idempotency_key: key() })).from_e164).toBeNull();
    await setUpTwilio();
    await expect(phone.startDial({ lead_id: jane, to_e164: janePhone, idempotency_key: key() })).rejects.toThrow(/caller ID/);
  });

  it('works out ring and talk time from what the browser saw, and puts them on the call you save', async () => {
    const d = await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: key() });
    // Placed a minute ago, so the browser's times are all in the past.
    const at0 = new Date(Date.now() - 60_000).toISOString();
    db.prepare('UPDATE phone_dial SET requested_at = ? WHERE id = ?').run(at0, d.dial_id);
    const at = (s: number) => new Date(Date.parse(at0) + s * 1000).toISOString();
    phone.dialEvent(d.dial_id, { state: 'ringing', at: at(1) });
    phone.dialEvent(d.dial_id, { state: 'answered', at: at(12) });
    phone.dialEvent(d.dial_id, { state: 'ringing', at: at(13) }); // late, ignored
    const r = phone.dialEvent(d.dial_id, { state: 'ended', at: at(12) });
    expect(r).toMatchObject({ state: 'ended', ring_seconds: 12, talk_seconds: 0 });

    const { call_id } = logManualCall(db, { lead_id: jane, idempotency_key: key(), outcome_code: 'no_answer', dial_ids: [d.dial_id] });
    expect(db.prepare('SELECT provider, ring_seconds, talk_seconds, state_confirmed_by FROM call WHERE id = ?').get(call_id))
      .toEqual({ provider: 'fake', ring_seconds: 12, talk_seconds: 0, state_confirmed_by: 'client' });
    expect(phoneDiagnostics(db)).toEqual([]);

    // Undo lets go of the dial, and the call saved in its place takes it again.
    const undone = voidCall(db, call_id, 'undo');
    expect(undone.dial_ids).toEqual([d.dial_id]);
    expect(phoneDiagnostics(db).map((x) => x.problems)).toEqual([['no outcome saved for it']]);
    const again = logManualCall(db, { lead_id: jane, idempotency_key: key(), outcome_code: 'no_answer', dial_ids: undone.dial_ids });
    expect((db.prepare('SELECT call_id FROM phone_dial WHERE id = ?').get(d.dial_id) as { call_id: string }).call_id).toBe(again.call_id);
    // A dial belongs to one call.
    expect(() => logManualCall(db, { lead_id: jane, idempotency_key: key(), outcome_code: 'no_answer', dial_ids: [d.dial_id] })).toThrow(/another call/);
  });

  it('keeps talk time you typed yourself', async () => {
    const d = await phone.startDial({ lead_id: jane, to_e164: janePhone, idempotency_key: key() });
    phone.dialEvent(d.dial_id, { state: 'answered' });
    phone.dialEvent(d.dial_id, { state: 'ended' });
    const { call_id } = logManualCall(db, { lead_id: jane, idempotency_key: key(), outcome_code: 'no_answer', talk_seconds: 300, dial_ids: [d.dial_id] });
    expect((db.prepare('SELECT talk_seconds FROM call WHERE id = ?').get(call_id) as { talk_seconds: number }).talk_seconds).toBe(300);
  });

  it("fills in ring and talk time from Twilio's record of the call once it's in", async () => {
    await setUpTwilio();
    const a = await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: key() });
    const b = await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: key() });
    phone.dialEvent(a.dial_id, { state: 'ended', provider_call_id: sid(1) });
    phone.dialEvent(b.dial_id, { state: 'answered', provider_call_id: sid(2) });
    phone.dialEvent(b.dial_id, { state: 'ended' });
    const { call_id } = logManualCall(db, { lead_id: jane, idempotency_key: key(), outcome_code: 'no_answer', dial_count: 2, dial_ids: [a.dial_id, b.dial_id] });

    // First dial: nobody picked up after 25 seconds. Second: rang 9 seconds, talked 95.
    twilio.calls.set(sid(1), {
      parent: { sid: sid(1), status: 'completed', start_time: t(0), end_time: t(25), duration: '25' },
      children: [{ sid: 'CAchild1', status: 'no-answer', start_time: t(0), end_time: t(25), duration: null }],
    });
    // Twilio hasn't got the second yet.
    expect(await phone.reconcile()).toBe(1);
    expect(phoneDiagnostics(db).map((x) => x.problems)).toEqual([['Twilio has not confirmed this call yet']]);
    twilio.calls.set(sid(2), {
      parent: { sid: sid(2), status: 'completed', start_time: t(100), end_time: t(205), duration: '105' },
      children: [{ sid: 'CAchild2', status: 'completed', start_time: t(100), end_time: t(204), duration: '95' }],
    });
    expect(await phone.reconcile()).toBe(1);
    expect(db.prepare('SELECT provider, provider_session_id, ring_seconds, talk_seconds, hangup_cause, state_confirmed_by FROM call WHERE id = ?').get(call_id))
      .toEqual({ provider: 'twilio', provider_session_id: sid(2), ring_seconds: 25 + 9, talk_seconds: 95, hangup_cause: 'completed', state_confirmed_by: 'provider' });
    expect((db.prepare("SELECT count(*) n FROM call_event WHERE call_id = ? AND event_type = 'call.record_reconciled'").get(call_id) as { n: number }).n).toBe(2);
    expect(phoneDiagnostics(db)).toEqual([]);
    // Signed in with the API key, never anything else.
    expect(twilio.seen.every((s) => s.auth === `Basic ${Buffer.from(`${SK}:${SECRET}`).toString('base64')}`)).toBe(true);
    expect(await phone.reconcile()).toBe(0);
  });

  it('reads busy and failed legs as not answered', () => {
    const r = readCallRecord(
      { sid: sid(3), status: 'completed', start_time: t(0), end_time: t(4), duration: '4' },
      [{ sid: 'CAx', status: 'busy', start_time: t(0), end_time: t(4), duration: null }],
    );
    expect(r).toMatchObject({ final: true, answered: false, ring_seconds: 4, talk_seconds: 0, hangup_cause: 'busy' });
    expect(readCallRecord({ sid: sid(4), status: 'in-progress', start_time: t(0), end_time: null, duration: null }, []).final).toBe(false);
  });

  it("refuses a caller ID that isn't on your Twilio account, and takes one you verified or just added", async () => {
    await setUpTwilio();
    const cell = uuidv7();
    db.prepare("INSERT INTO caller_number (id, e164, label, created_at) VALUES (?, '+15745550123', 'My cell', ?)").run(cell, new Date().toISOString());
    await expect(phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: cell, idempotency_key: key() }))
      .rejects.toThrow("(574) 555-0123 isn't on your Twilio account, so Twilio can't call from it. To use it, call from that phone and pick the outcome here");
    expect(db.prepare('SELECT count(*) n FROM phone_dial').get()).toEqual({ n: 0 });
    // Logging the call by hand from that number still works.
    const { call_id } = logManualCall(db, { lead_id: jane, idempotency_key: key(), outcome_code: 'no_answer', from_number_id: cell });
    expect(db.prepare('SELECT from_number_id FROM call WHERE id = ?').get(call_id)).toEqual({ from_number_id: cell });
    // Verified with Twilio a moment later: a miss reads the list again.
    twilio.verified.push('+15745550123');
    expect(await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: cell, idempotency_key: key() })).toMatchObject({ from_e164: '+15745550123' });
    // A Twilio number is read once and remembered.
    const reads = () => twilio.seen.filter((x) => x.url.includes('/IncomingPhoneNumbers.json?')).length;
    const before = reads();
    await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: key() });
    await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: key() });
    expect(reads()).toBe(before);
  });

  it('says how the lead\'s side of a call ended, for a call refused at once', async () => {
    await setUpTwilio();
    twilio.calls.set(sid(7), { parent: { sid: sid(7), status: 'completed' }, children: [{ sid: 'CAchild7', status: 'busy', start_time: t(0), end_time: t(0), duration: '0' }] });
    expect(await phone.whyEnded({ call_sid: sid(7) })).toEqual({ lead_status: 'busy', seconds: 0, error_code: null });
    // Refused by Twilio itself: its error log names the lead's leg.
    twilio.calls.set(sid(8), { parent: { sid: sid(8), status: 'completed' }, children: [{ sid: 'CAchild8', status: 'failed', start_time: t(0), end_time: t(0), duration: '0' }] });
    twilio.alerts = [{ error_code: '10004', date_created: 'Thu, 17 Dec 2026 19:41:08 +0000', alert_text: '', resource_sid: 'CAchild8' }];
    expect(await phone.whyEnded({ call_sid: sid(8) })).toEqual({ lead_status: 'failed', seconds: 0, error_code: '10004' });
    await expect(phone.whyEnded({ call_sid: 'nope' })).rejects.toThrow();
  });

  it('lists only the numbers on your Twilio account as caller IDs, not verified ones, and none to filter by without Twilio', async () => {
    expect(await phone.callerIds()).toEqual({ checked: false, e164s: [] });
    await setUpTwilio();
    twilio.verified.push('+15745550125');
    const r = await phone.callerIds();
    expect(r.checked).toBe(true);
    expect(r.e164s.length).toBeGreaterThan(0);
    expect(r.e164s).not.toContain('+15745550125');
    expect(r.e164s).not.toContain('+15745550199');
    const down = new Phone(db, secrets, async () => { throw new Error('offline'); });
    expect(await down.callerIds()).toEqual({ checked: false, e164s: [] });
  });

  it('reads your Twilio credit left, and has none to show until the keys are saved', async () => {
    expect(await phone.balance()).toBeNull();
    phone.saveKeys({ account_sid: AC, api_key_sid: SK, api_key_secret: SECRET });
    expect(await phone.balance()).toEqual({ balance: 12.34, currency: 'USD' });
  });

  it("dials anyway when Twilio can't be asked which numbers are yours", async () => {
    await setUpTwilio();
    const cell = uuidv7();
    db.prepare("INSERT INTO caller_number (id, e164, label, created_at) VALUES (?, '+15745550124', 'Cell', ?)").run(cell, new Date().toISOString());
    const down = new Phone(db, secrets, async () => { throw new Error('offline'); });
    expect(await down.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: cell, idempotency_key: key() })).toMatchObject({ provider: 'twilio' });
  });

  it('a fresh Calling screen ends any dial left open from before', async () => {
    const d = await phone.startDial({ lead_id: jane, to_e164: janePhone, idempotency_key: key() });
    phone.dialEvent(d.dial_id, { state: 'answered' });
    phone.token(true);
    expect(db.prepare('SELECT state, error FROM phone_dial WHERE id = ?').get(d.dial_id)).toMatchObject({ state: 'ended', error: expect.stringMatching(/closed or reloaded/) });
  });
});

describe('3-way calls', () => {
  const status = (leg: string, s: string) => { twilio.calls.get(leg)!.parent.status = s; };
  const browser = (n: number, dialedLead = false) => {
    twilio.calls.set(sid(n), { parent: { sid: sid(n), status: 'in-progress' }, children: dialedLead ? [{ sid: sid(n + 1), status: 'ringing' }] : [] });
    return sid(n);
  };

  it('calls the lead into a room, adds someone, holds, drops them, and hangs everyone up', async () => {
    await setUpTwilio();
    await phone.saveSettings({ outgoing_3way_url: OUT3 });
    await phone.saveSettings({ three_way: true });
    expect(phone.token(false)).toMatchObject({ provider: 'twilio', three_way: true });
    const d = await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: key() });
    expect(d.three_way).toBe(true);

    // The browser is in the room: the lead is called into it from your caller ID, and the dial follows the lead's call.
    const r = await phone.callLead(d.dial_id, { browser_sid: browser(500) });
    expect(r.problem).toBeNull();
    const join = twilio.seen.find((s) => s.method === 'POST' && s.url.includes(`/Conferences/${d.dial_id}/Participants.json`))!;
    expect(Object.fromEntries(new URLSearchParams(join.body))).toMatchObject({ From: '+16145550199', To: janePhone, EarlyMedia: 'true', Beep: 'false', EndConferenceOnExit: 'false' });
    expect((db.prepare('SELECT provider_call_id FROM phone_dial WHERE id = ?').get(d.dial_id) as { provider_call_id: string }).provider_call_id).toBe(r.lead_sid);
    // Asked again (a second accept), it calls nobody new.
    expect((await phone.callLead(d.dial_id, { browser_sid: sid(500) })).lead_sid).toBe(r.lead_sid);
    expect(twilio.legs).toBe(1);

    expect(await phone.room(d.dial_id)).toEqual({ lead: { sid: r.lead_sid, status: 'ringing', hold: false }, others: [] });
    status(r.lead_sid!, 'in-progress');

    // Add someone, then talk to them alone: the lead on hold.
    let room = await phone.addCaller(d.dial_id, { to: '+13175550100' });
    const other = room.others[0]!;
    expect(other).toMatchObject({ to: '+13175550100', status: 'ringing', hold: false });
    room = await phone.hold(d.dial_id, { sid: r.lead_sid, hold: true });
    expect(room.lead).toMatchObject({ status: 'in-progress', hold: true });
    expect(twilio.rooms.get(d.dial_id)!.hold.has(r.lead_sid!)).toBe(true);
    await expect(phone.hold(d.dial_id, { sid: sid(12345), hold: true })).rejects.toThrow(/isn't in this room/);

    // Hang up on them while it still rings: cancelled. The lead stays.
    room = await phone.drop(d.dial_id, { sid: other.sid });
    expect(room.others[0]!.status).toBe('canceled');
    await expect(phone.drop(d.dial_id, { sid: r.lead_sid })).rejects.toThrow(/isn't one you added/);

    // You hang up: the lead's call is ended too, and the room is gone.
    await phone.endRoom(d.dial_id);
    expect(twilio.calls.get(r.lead_sid!)!.parent.status).toBe('completed');
    await expect(phone.room(d.dial_id)).rejects.toThrow(/ended/);
  });

  it('the switch points the TwiML App at the matching outgoing Bin', async () => {
    // Before Twilio is set up, the switch just saves.
    await phone.saveSettings({ three_way: true });
    await phone.saveSettings({ three_way: false });
    expect(twilio.pointed).toEqual([]);

    await setUpTwilio();
    twilio.appUrl = 'https://example.com/old';
    // Without the Bin's URL saved, the switch can't point the App anywhere, so it's refused.
    await expect(phone.saveSettings({ three_way: true })).rejects.toThrow(/Paste the "Outgoing \(3-way\)" Bin's URL first/);
    expect(phone.status().settings.three_way).toBe(false);

    // Saving the outgoing Bin's URL (3-way off) points the App at it; the 3-way one waits for the switch.
    await phone.saveSettings({ outgoing_url: OUT, incoming_url: IN });
    await phone.saveSettings({ outgoing_3way_url: OUT3 });
    expect(twilio.pointed).toEqual([OUT]);
    expect(await phone.check()).toMatchObject({ app_url: OUT, app_bin: 'outgoing' });

    await phone.saveSettings({ three_way: true });
    expect(twilio.appUrl).toBe(OUT3);
    expect(await phone.check()).toMatchObject({ app_url: OUT3, app_bin: 'outgoing_3way' });
    // Changed in Twilio by hand: the check says so, and how to fix it.
    twilio.appUrl = OUT;
    await expect(phone.check()).rejects.toThrow(/doesn't send calls to the "Outgoing \(3-way\)" Bin.*off and on again/);

    await phone.saveSettings({ three_way: false });
    await phone.saveSettings({ three_way: true });
    await phone.saveSettings({ three_way: false });
    expect(twilio.pointed).toEqual([OUT, OUT3, OUT, OUT3, OUT]);
    expect(twilio.seen.filter((s) => s.method === 'POST' && s.url.includes('/Applications/')).every((s) => new URLSearchParams(s.body).get('VoiceMethod') === 'POST')).toBe(true);
  });

  it("calls nobody when the TwiML App still has the 1-to-1 Bin (the lead was already dialed)", async () => {
    await setUpTwilio();
    await phone.saveSettings({ outgoing_3way_url: OUT3 });
    await phone.saveSettings({ three_way: true });
    twilio.appUrl = OUT; // someone set it back by hand in Twilio
    const d = await phone.startDial({ lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: key() });
    const r = await phone.callLead(d.dial_id, { browser_sid: browser(600, true) });
    expect(r).toMatchObject({ lead_sid: null, problem: expect.stringMatching(/Outgoing \(3-way\)/) });
    expect(twilio.legs).toBe(0);
  });

  it('needs Twilio, and is off until turned on', async () => {
    const d = await phone.startDial({ lead_id: jane, to_e164: janePhone, idempotency_key: key() });
    expect(d).toMatchObject({ provider: 'fake', three_way: false });
    await expect(phone.callLead(d.dial_id, { browser_sid: sid(700) })).rejects.toThrow(/need Twilio/);
  });

  it("reads the lead's own call in a room for ring and talk time", () => {
    const leg = { sid: sid(1), status: 'completed', direction: 'outbound-api', start_time: t(0), end_time: t(75), duration: '60' };
    expect(readCallRecord(leg, [leg])).toMatchObject({ final: true, answered: true, ring_seconds: 15, talk_seconds: 60, hangup_cause: 'completed' });
  });
});

describe('New number', () => {
  it('searches near a town: nearest first, with about how far', async () => {
    await setUpTwilio();
    const found = await phone.availableNumbers({ lat: 41.6071, lng: -86.7217, miles: 25 });
    expect(found.numbers.map((n) => [n.e164, n.town, n.miles])).toEqual([['+12195550401', 'La Porte', 0], ['+12195550402', 'Michigan City', 11]]);
  });

  it("buys a number Twilio has free, makes callbacks ring here, and releases the burned one after 14 days unless you keep it", async () => {
    await setUpTwilio();
    await phone.saveSettings({ incoming_url: 'https://handler.twilio.com/twiml/EH0123456789' });
    const found = await phone.availableNumbers('614');
    // Twilio leaves the town out of some: the rate center stands in. Listed by town.
    expect(found).toEqual({ monthly_price: 1.15, numbers: [
      { e164: '+16145550301', town: 'Columbus', town_from: 'rate_center', region: 'OH', miles: null },
      { e164: '+16145550302', town: 'Columbus', town_from: 'locality', region: 'OH', miles: null },
      { e164: '+16145550303', town: 'Worthingtn', town_from: 'rate_center', region: 'OH', miles: null },
      { e164: '+16145550304', town: null, town_from: null, region: 'OH', miles: null },
    ] });

    // The first bought number replaces the one added by hand: that one is retired, but it isn't Twilio's to release.
    const a = await phone.buyNumber({ e164: '+16145550301', label: 'Columbus 1', replaces_number_id: num });
    expect(a.replaced).toMatchObject({ id: num, release_after: null });
    const buy = twilio.seen.find((s) => s.method === 'POST')!;
    expect(Object.fromEntries(new URLSearchParams(buy.body))).toEqual({ PhoneNumber: '+16145550301', FriendlyName: 'Columbus 1', VoiceUrl: 'https://handler.twilio.com/twiml/EH0123456789', VoiceMethod: 'POST' });
    expect(db.prepare('SELECT provider, provider_number_id, status, label FROM caller_number WHERE id = ?').get(a.id))
      .toEqual({ provider: 'twilio', provider_number_id: `PN${'1'.padStart(32, '0')}`, status: 'active', label: 'Columbus 1' });
    expect(db.prepare('SELECT status, retire_reason FROM caller_number WHERE id = ?').get(num)).toEqual({ status: 'retired', retire_reason: 'burned: replaced by +16145550301' });
    await expect(phone.buyNumber({ e164: '+16145550301' })).rejects.toThrow(/already listed/);

    // That one burns too: it rings here for 14 days, then goes back to Twilio.
    const b = await phone.buyNumber({ e164: '+16145550302', replaces_number_id: a.id });
    const after = Date.parse(b.replaced!.release_after!);
    expect(after - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
    expect(await phone.releaseDue(new Date(after - 60_000).toISOString())).toBe(0);
    expect(await phone.releaseDue(new Date(after + 60_000).toISOString())).toBe(1);
    expect(twilio.owned.has(`PN${'1'.padStart(32, '0')}`)).toBe(false);
    expect((db.prepare('SELECT released_at FROM caller_number WHERE id = ?').get(a.id) as { released_at: string | null }).released_at).not.toBeNull();
    const { updateNumber, keepNumber } = await import('../../src/server/domain/numbers.js');
    expect(() => updateNumber(db, a.id, { status: 'active' })).toThrow(/given back to Twilio/);

    // Keep it: a third replaces b, and b is kept instead of released.
    const c = await phone.buyNumber({ e164: '+16145550301'.replace('301', '303'), replaces_number_id: b.id });
    expect(c.replaced?.release_after).toBeTruthy();
    keepNumber(db, b.id);
    expect(await phone.releaseDue(new Date(Date.now() + 30 * 86_400_000).toISOString())).toBe(0);
    expect(twilio.owned.size).toBe(2);
  });
});

describe('phone routes', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildApp({ db, config: { ...tempConfig(), dataDir }, token: TOKEN, secrets, phone });
  });

  it('saves the keys, checks them with Twilio, and never sends a secret back', async () => {
    let r = await app.inject({ method: 'PUT', url: '/api/phone/keys', headers: write, payload: { account_sid: AC, api_key_sid: SK, api_key_secret: SECRET } });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain(SECRET);
    r = await app.inject({ method: 'PUT', url: '/api/phone/settings', headers: write, payload: { twiml_app_sid: AP } });
    expect(r.json().provider).toBe('twilio');
    r = await app.inject({ method: 'POST', url: '/api/phone/check', headers: write, payload: {} });
    expect(r.json()).toEqual({ account: `account ${AC}`, app: 'CRM calls', app_url: 'https://handler.twilio.com/twiml/EHout', app_bin: null, errors: [] });
    r = await app.inject({ method: 'POST', url: '/api/phone/token', headers: write, payload: { fresh: true } });
    expect(r.json()).toMatchObject({ provider: 'twilio', identity: 'crm' });
    r = await app.inject({ method: 'POST', url: '/api/phone/dials', headers: write, payload: { lead_id: jane, to_e164: janePhone, from_number_id: num, idempotency_key: key() } });
    expect(r.json()).toMatchObject({ provider: 'twilio', duplicate: false });
    const dial = r.json().dial_id;
    r = await app.inject({ method: 'POST', url: `/api/phone/dials/${dial}/events`, headers: write, payload: { state: 'ended', provider_call_id: sid(9) } });
    expect(r.json().state).toBe('ended');
    // The dials are the ones really placed: a count sent with them (arrow keys) is ignored.
    r = await app.inject({ method: 'POST', url: `/api/leads/${jane}/calls`, headers: write, payload: { idempotency_key: key(), outcome_code: 'no_answer', dial_ids: [dial], dial_count: 4 } });
    expect(r.statusCode).toBe(200);
    expect((db.prepare('SELECT dial_count FROM call WHERE id = ?').get(r.json().call_id) as { dial_count: number }).dial_count).toBe(1);
    r = await app.inject({ method: 'GET', url: '/api/phone/diagnostics', headers: auth });
    expect(r.json().dials[0].problems).toEqual(['Twilio has not confirmed this call yet']);
    r = await app.inject({ method: 'DELETE', url: '/api/phone/keys', headers: write });
    expect(r.json().provider).toBe('fake');
  });

  it("says when the TwiML App doesn't send calls to the outgoing Bin, and shows Twilio's latest errors", async () => {
    await app.inject({ method: 'PUT', url: '/api/phone/keys', headers: write, payload: { account_sid: AC, api_key_sid: SK, api_key_secret: SECRET } });
    await app.inject({ method: 'PUT', url: '/api/phone/settings', headers: write, payload: { twiml_app_sid: AP, incoming_url: 'https://handler.twilio.com/twiml/EHin' } });
    const check = () => app.inject({ method: 'POST', url: '/api/phone/check', headers: write, payload: {} });
    twilio.appUrl = null;
    let r = await check();
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('Your TwiML App "CRM calls" has no Request URL, so Twilio hangs up every call (31005)');
    twilio.appUrl = 'https://handler.twilio.com/twiml/EHin';
    expect((await check()).json().error).toContain('sends calls to the "incoming" Bin');
    twilio.appUrl = 'https://handler.twilio.com/twiml/EHout';
    twilio.alerts = [{ error_code: '13214', date_created: 'Mon, 30 Nov 2026 14:20:00 +0000', alert_text: 'Msg=Dial%3A+Invalid+callerId+value&sourceComponent=12000', more_info: 'https://www.twilio.com/docs/errors/13214' }];
    r = await check();
    expect(r.json().errors).toEqual([{ code: '13214', at: '2026-11-30T14:20:00.000Z', message: 'Dial: Invalid callerId value', more_info: 'https://www.twilio.com/docs/errors/13214', call_sid: null }]);
  });

  it("says why Twilio turned the keys down, with Twilio's own words", async () => {
    // The account's Auth Token in place of the API key's secret: the commonest mix-up.
    await app.inject({ method: 'PUT', url: '/api/phone/keys', headers: write, payload: { account_sid: AC, api_key_sid: SK, api_key_secret: 'f'.repeat(32) } });
    const r = await app.inject({ method: 'POST', url: '/api/phone/check', headers: write, payload: {} });
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toContain('Twilio said: Authenticate, error 20003');
    expect(r.json().error).toContain('not your account\'s Auth Token');
  });

  it('keeps a call recorded on this computer only once you tick the consent box, plays it back, and keeps its text', async () => {
    let r = await app.inject({ method: 'POST', url: '/api/phone/dials', headers: write, payload: { lead_id: jane, to_e164: janePhone, idempotency_key: key() } });
    expect(r.json().record).toBe(false);
    const dial = r.json().dial_id as string;
    // A tiny WebM: the EBML header, then filler.
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(400, 7)]);
    const send = (body: Buffer, id = dial) => app.inject({
      method: 'POST', url: `/api/phone/dials/${id}/recording`, headers: { ...write, 'content-type': 'application/octet-stream', 'x-seconds': '42.4' }, payload: body,
    });
    r = await send(webm);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('Recording is off');

    r = await app.inject({ method: 'PUT', url: '/api/phone/settings', headers: write, payload: { record_calls: true } });
    expect(r.json().settings.record_calls).toBe(true);
    r = await app.inject({ method: 'POST', url: '/api/phone/dials', headers: write, payload: { lead_id: jane, to_e164: janePhone, idempotency_key: key() } });
    expect(r.json().record).toBe(true);
    expect((await send(Buffer.from('not a recording at all'.repeat(20)))).statusCode).toBe(400);
    expect((await send(webm, 'no-such-dial')).statusCode).toBe(404);
    expect((await send(webm)).statusCode).toBe(200);

    r = await app.inject({ method: 'GET', url: `/api/phone/dials/${dial}/recording`, headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('audio/webm');
    expect(r.rawPayload.equals(webm)).toBe(true);
    expect(r.headers['accept-ranges']).toBe('bytes');
    // Byte ranges, so the player can seek.
    r = await app.inject({ method: 'GET', url: `/api/phone/dials/${dial}/recording`, headers: { ...auth, range: 'bytes=10-19' } });
    expect(r.statusCode).toBe(206);
    expect(r.headers['content-range']).toBe(`bytes 10-19/${webm.length}`);
    expect(r.rawPayload.equals(webm.subarray(10, 20))).toBe(true);
    r = await app.inject({ method: 'GET', url: `/api/phone/dials/${dial}/recording`, headers: { ...auth, range: 'bytes=-5' } });
    expect(r.rawPayload.equals(webm.subarray(-5))).toBe(true);
    r = await app.inject({ method: 'GET', url: `/api/phone/dials/${dial}/recording`, headers: { ...auth, range: `bytes=${webm.length}-` } });
    expect(r.statusCode).toBe(416);
    r = await app.inject({ method: 'PUT', url: `/api/phone/dials/${dial}/transcript`, headers: write, payload: { text: 'You: Hi, is this Jane?\nLead: Yes it is.' } });
    expect(r.statusCode).toBe(200);

    // Saved with the call, it shows on the lead's calls.
    r = await app.inject({ method: 'POST', url: `/api/leads/${jane}/calls`, headers: write, payload: { idempotency_key: key(), outcome_code: 'no_answer', dial_ids: [dial] } });
    expect(r.statusCode).toBe(200);
    r = await app.inject({ method: 'GET', url: `/api/leads/${jane}`, headers: auth });
    const call = (r.json().calls as { recordings: unknown[] }[]).find((c) => c.recordings.length);
    expect(call?.recordings).toEqual([{ dial_id: dial, seconds: 42, transcript: 'You: Hi, is this Jane?\nLead: Yes it is.' }]);

    // A dial with nothing recorded has nothing to play.
    const other = (await app.inject({ method: 'POST', url: '/api/phone/dials', headers: write, payload: { lead_id: jane, to_e164: janePhone, idempotency_key: key() } })).json().dial_id;
    expect((await app.inject({ method: 'GET', url: `/api/phone/dials/${other}/recording`, headers: auth })).statusCode).toBe(404);
  });
});
