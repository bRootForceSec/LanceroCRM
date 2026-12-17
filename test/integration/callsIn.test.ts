import { describe, it, expect, beforeEach } from 'vitest';
import { tempConfig, sampleCsv } from '../helpers.js';
import { openDatabase, type DB } from '../../src/server/db/connection.js';
import { parseSpreadsheet } from '../../src/server/domain/spreadsheet.js';
import { suggestMapping } from '../../src/server/domain/mapping.js';
import { commitImport } from '../../src/server/domain/importer.js';
import { logManualCall } from '../../src/server/domain/calls.js';
import { getLeadDetail } from '../../src/server/domain/leads.js';
import { Phone } from '../../src/server/domain/phone.js';
import { blockedNumbers, blockNumber, callsInBetween, markCallInSeen, readCallIn, setTranscript, unblockNumber, unseenCallsIn } from '../../src/server/domain/callsIn.js';
import type { Fetch } from '../../src/server/domain/googleCalendar.js';
import { Secrets } from '../../src/server/ai/settings.js';
import { twimlBins } from '../../src/shared/phone.js';

const AC = `AC${'a'.repeat(32)}`;
const SK = `SK${'b'.repeat(32)}`;
const AP = `AP${'c'.repeat(32)}`;
const SECRET = 'the-api-key-secret-0123456789';
const sid = (n: number) => `CA${String(n).padStart(32, '0')}`;
const rec = (n: number) => `RE${String(n).padStart(32, '0')}`;
const NOW = Date.parse('2026-11-20T16:00:00Z');
const t = (minAgo: number) => new Date(NOW - minAgo * 60_000).toUTCString();

type Obj = Record<string, unknown>;

/** Twilio's Calls and Recordings APIs, just enough for calls in. */
class FakeTwilio {
  calls: Obj[] = [];
  children = new Map<string, Obj[]>();
  recordings = new Map<string, Obj[]>();
  ended: string[] = [];
  fetch: Fetch = async (url, init) => {
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => '', arrayBuffer: async () => new TextEncoder().encode('MP3DATA').buffer as ArrayBuffer });
    if (url.includes('/Calls.json?StartTime%3E=')) return ok({ calls: this.calls });
    const kids = /ParentCallSid=(CA\w+)/.exec(url);
    if (kids) return ok({ calls: this.children.get(kids[1]!) ?? [] });
    const recs = /Recordings\.json\?CallSid=(CA\w+)/.exec(url);
    if (recs) return ok({ recordings: this.recordings.get(recs[1]!) ?? [] });
    if (/Recordings\/RE\w+\.mp3$/.test(url)) return ok(null);
    const one = /\/Calls\/(CA\w+)\.json$/.exec(url);
    if (one && init?.method === 'POST') {
      this.ended.push(one[1]!);
      return ok({});
    }
    if (one) return ok({ sid: one[1], parent_call_sid: one[1] === sid(99) ? sid(1) : null, to: one[1] === sid(1) ? '+16145550199' : 'client:crm' });
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };
}

let db: DB;
let phone: Phone;
let twilio: FakeTwilio;
let jane: string;
let janePhone: string;

const inbound = (n: number, from: string, minAgo: number, status = 'completed'): Obj => ({
  sid: sid(n), status, direction: 'inbound', from, to: '+16145550199', parent_call_sid: null, start_time: t(minAgo + 1), end_time: status === 'completed' ? t(minAgo) : null, duration: '60',
});

beforeEach(async () => {
  const c = tempConfig();
  db = openDatabase(c.dbFile);
  const parsed = await parseSpreadsheet(sampleCsv(), 'a.csv');
  const sheet = parsed.sheets[0]!;
  commitImport(db, parsed, sheet, suggestMapping(sheet.headers), { name: 'b1' });
  const j = db.prepare("SELECT id, phone_e164 FROM lead WHERE first_name = 'Jane'").get() as { id: string; phone_e164: string };
  jane = j.id;
  janePhone = j.phone_e164;
  db.prepare("INSERT INTO caller_number (id, e164, label, created_at) VALUES ('n1', '+16145550199', 'Line A', ?)").run(new Date().toISOString());
  twilio = new FakeTwilio();
  phone = new Phone(db, Secrets.inDataDir(c.dataDir), twilio.fetch);
  phone.saveKeys({ account_sid: AC, api_key_sid: SK, api_key_secret: SECRET });
  phone.saveSettings({ twiml_app_sid: AP });
});

describe('the incoming Bin', () => {
  it('rings the CRM, then reads the greeting and records, and hangs up once the recording is in', () => {
    const bin = twimlBins('crm', 'Hi, it\'s Al & co. <Leave> a {{message}}').incoming;
    // Plain TwiML (Twilio refuses text between the verbs): the recording's action hangs up instead of asking the Bin again.
    expect(bin).not.toContain('{{#');
    expect(bin).toContain('action="https://twimlets.com/echo?Twiml=%3CResponse%3E%3CHangup%2F%3E%3C%2FResponse%3E" method="GET"');
    expect(bin).toContain('<Client>crm</Client>');
    expect(bin).toContain('<Say voice="Polly.Matthew">Hi, it\'s Al &amp; co. &lt;Leave&gt; a message</Say>');
    expect(bin).toMatch(/<Record maxLength="120"[^>]*\/>\n<\/Response>$/);
    expect(phone.status().twiml.incoming).toContain("I'll call you right back");
    phone.saveSettings({ voicemail_greeting: 'Leave a message for Al.' });
    expect(phone.status().twiml.incoming).toContain('<Say voice="Polly.Matthew">Leave a message for Al.</Say>');
  });
});

describe('calls to your numbers', () => {
  it('says how a call went: voicemail, answered or missed, and waits for one still settling', () => {
    const done = inbound(1, '+1', 5);
    expect(readCallIn(done, [], [{ sid: rec(1), call_sid: sid(1), status: 'completed', duration: '14' }], NOW)).toMatchObject({ result: 'voicemail', recording_id: rec(1), voicemail_seconds: 14 });
    expect(readCallIn(done, [{ sid: sid(2), status: 'completed', duration: '95', start_time: null, end_time: null }], [], NOW)).toMatchObject({ result: 'answered', talk_seconds: 95 });
    // A hang-up at the beep isn't a voicemail.
    expect(readCallIn(done, [{ sid: sid(2), status: 'no-answer', duration: '0', start_time: null, end_time: null }], [{ sid: rec(1), call_sid: sid(1), status: 'completed', duration: '1' }], NOW)).toMatchObject({ result: 'missed' });
    expect(readCallIn(inbound(1, '+1', 0, 'in-progress'), [], [], NOW)).toBeNull();
    expect(readCallIn(done, [], [{ sid: rec(1), call_sid: sid(1), status: 'processing', duration: null }], NOW)).toBeNull();
    expect(readCallIn({ ...done, end_time: new Date(NOW - 5000).toUTCString() }, [], [], NOW)).toBeNull();
  });

  it('keeps each call in once, matches it to the lead with the number, and shows it on the lead, the day and the alerts', async () => {
    twilio.calls = [
      inbound(1, janePhone, 30),
      inbound(2, '+13175550123', 20),
      inbound(3, janePhone, 10),
      inbound(4, janePhone, 0, 'in-progress'),
      { ...inbound(5, 'client:crm', 15), to: '+13175550000' },
    ];
    twilio.recordings.set(sid(1), [{ sid: rec(1), call_sid: sid(1), status: 'completed', duration: '22' }]);
    twilio.children.set(sid(3), [{ sid: sid(30), status: 'completed', duration: '80', start_time: null, end_time: null }]);
    const other = db.prepare('SELECT lead_id FROM lead_number WHERE e164 = ? AND lead_id != ?').get(janePhone, jane) as { lead_id: string } | undefined;
    expect(other).toBeTruthy();
    logManualCall(db, { lead_id: jane, idempotency_key: 'k-jane-0001', outcome_code: 'no_answer' });
    expect(await phone.checkCallsIn(NOW)).toBe(3);
    expect(await phone.checkCallsIn(NOW)).toBe(0);

    const day = callsInBetween(db, '2026-11-20T00:00:00.000Z', '2026-11-21T00:00:00.000Z');
    expect(day.map((c) => [c.from_e164, c.result, c.lead_id, c.to_label])).toEqual([
      [janePhone, 'answered', jane, 'Line A'],
      ['+13175550123', 'missed', null, 'Line A'],
      [janePhone, 'voicemail', jane, 'Line A'],
    ]);
    // Two leads share Jane's number here: the one you called last is the one the call is put with.
    expect(day[2]).toMatchObject({ voicemail_seconds: 22, lead_name: expect.stringContaining('Jane') });

    const lead = getLeadDetail(db, '', jane);
    expect(lead.calls_in.map((c) => c.result)).toEqual(['answered', 'voicemail']);

    // The alerts: missed and voicemails, not ones you answered, until you open or dismiss them.
    expect(unseenCallsIn(db, new Date(NOW).toISOString()).map((c) => c.result)).toEqual(['voicemail', 'missed']);
    const vm = day[2]!;
    markCallInSeen(db, vm.id);
    expect(unseenCallsIn(db, new Date(NOW).toISOString()).map((c) => c.result)).toEqual(['missed']);

    // A blocked number never alerts, but its calls stay on the day, marked blocked; unblocking brings the alert back.
    blockNumber(db, { e164: '+13175550123', note: 'keeps calling' });
    blockNumber(db, { e164: '+13175550123' });
    expect(blockedNumbers(db)).toEqual([expect.objectContaining({ e164: '+13175550123', note: 'keeps calling' })]);
    expect(unseenCallsIn(db, new Date(NOW).toISOString())).toEqual([]);
    expect(callsInBetween(db, '2026-11-20T00:00:00.000Z', '2026-11-21T00:00:00.000Z').map((c) => c.blocked)).toEqual([0, 1, 0]);
    expect(() => blockNumber(db, { e164: 'call me' })).toThrow();
    unblockNumber(db, '+13175550123');
    expect(unseenCallsIn(db, new Date(NOW).toISOString()).map((c) => c.result)).toEqual(['missed']);

    setTranscript(db, vm.id, '  Hi, this is Jane, call me back.  ');
    expect(getLeadDetail(db, '', jane).calls_in[1]!.transcript).toBe('Hi, this is Jane, call me back.');
    expect(() => setTranscript(db, day[1]!.id, 'no voicemail here')).toThrow('no such voicemail');

    expect((await phone.voicemailAudio(vm.id)).toString()).toBe('MP3DATA');
    await expect(phone.voicemailAudio(day[1]!.id)).rejects.toThrow('no such voicemail');

    // Once the call that was still on ends, the next look keeps it.
    twilio.calls[3] = inbound(4, janePhone, 2);
    expect(await phone.checkCallsIn(NOW)).toBe(1);
  });

  it('hanging up on a caller ends their side too, so they never hear the greeting', async () => {
    await phone.endIncoming({ call_sid: sid(99) });
    expect(twilio.ended).toEqual([sid(1)]);
    await expect(phone.endIncoming({ call_sid: 'nope' })).rejects.toThrow();
  });

  it('says which of your numbers a caller dialed, with its label', async () => {
    expect(await phone.incomingTo({ call_sid: sid(99) })).toEqual({ to_e164: '+16145550199', label: 'Line A' });
    await expect(phone.incomingTo({ call_sid: 'nope' })).rejects.toThrow();
  });

  it('does nothing before Twilio is set up', async () => {
    phone.clearKeys();
    expect(await phone.checkCallsIn(NOW)).toBe(0);
  });
});
