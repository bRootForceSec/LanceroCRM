import { describe, it, expect, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/http/app.js';
import { tempDb } from '../helpers.js';
import type { DB } from '../../src/server/db/connection.js';
import { ArmorClient, readReply, recordSpamCheck, codeInTexts, SpamTextWatcher, type CarrierResult } from '../../src/server/domain/spamCheck.js';
import type { TwilioMessage } from '../../src/server/domain/twilio.js';
import { TwilioApi } from '../../src/server/domain/twilio.js';
import { addNumber, numberChecks } from '../../src/server/domain/numbers.js';
import { setSetting } from '../../src/server/core/settings.js';

const TOKEN = 'test-token-0123456789abcdef0123456789abcdef';
const auth = { host: '127.0.0.1:5170', cookie: `mpcrm_session=${TOKEN}` };
const write = { ...auth, origin: 'http://127.0.0.1:5170' };
const SET = '0192d6a0-1111-7aaa-8bbb-123456789abc';

type Sent = { method: string; params?: any; session: string | null };
/** A fake ARMOR: answers each JSON-RPC call with `tool(name, args)`, as JSON or as SSE. */
function fakeArmor(tool: (name: string, args: any) => unknown, sse = false) {
  const sent: Sent[] = [];
  const fetcher = async (_url: string, init: { headers: Record<string, string>; body: string }) => {
    const m = JSON.parse(init.body);
    sent.push({ method: m.method, params: m.params, session: init.headers['mcp-session-id'] ?? null });
    if (m.id === undefined) return new Response(null, { status: 202 });
    const result = m.method === 'tools/call' ? tool(m.params.name, m.params.arguments) : { protocolVersion: '2025-03-26', capabilities: {} };
    const body = JSON.stringify({ jsonrpc: '2.0', id: m.id, result });
    return sse
      ? new Response(`event: message\ndata: ${body}\n\n`, { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' } })
      : new Response(body, { headers: { 'content-type': 'application/json' } });
  };
  return { client: new ArmorClient(fetcher as any, 'https://armor.test/mcp'), sent };
}
const text = (o: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });

let db: DB;
beforeEach(() => {
  db = tempDb().db;
});

describe('ArmorClient', () => {
  it('opens a session, then calls a tool; reads structuredContent from a JSON reply', async () => {
    const { client, sent } = fakeArmor(() => ({ content: [{ type: 'text', text: 'x' }], structuredContent: { set_id: SET } }));
    expect(await client.call('confirm_number_check', { phone_number: '+15745550100', code: '12345' })).toEqual({ set_id: SET });
    expect(sent.map((s) => s.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    await client.call('confirm_number_check', { phone_number: '+15745550100', code: '12345' });
    expect(sent.filter((s) => s.method === 'initialize')).toHaveLength(1);
  });

  it('reads an SSE reply with JSON as text, and keeps the session id', async () => {
    const { client, sent } = fakeArmor(() => text({ verdict: 'running', retry_after_seconds: 7 }), true);
    expect(await client.call('number_check_results', { phone_number: '+1', set_id: SET })).toEqual({ verdict: 'running', retry_after_seconds: 7 });
    expect(sent.at(-1)!.session).toBe('sess-1');
  });

  it("turns ARMOR's refusal into an error in its words", async () => {
    const { client } = fakeArmor(() => ({ content: [{ type: 'text', text: 'MCP error -32602: That code is not right.' }], isError: true }));
    await expect(client.call('confirm_number_check', { phone_number: '+1', code: '1' })).rejects.toThrow('That code is not right.');
  });

  it('readReply picks the answer with its id out of several events', () => {
    const body = 'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"jsonrpc":"2.0","id":4,"result":{"ok":1}}\n\n';
    expect(readReply(body, 'text/event-stream', 4).result).toEqual({ ok: 1 });
  });
});

describe('recordSpamCheck', () => {
  const rep = (id: string) => (db.prepare('SELECT reputation_status FROM caller_number WHERE id = ?').get(id) as any).reputation_status;
  const c = (carrier: string, outcome: CarrierResult['outcome'], label?: string): CarrierResult => ({ carrier, outcome, label });

  it('flagged on one carrier: flagged, and the checklist says which', () => {
    const { id } = addNumber(db, { number: '5745550100' });
    expect(recordSpamCheck(db, id, [c('AT&T', 'clear'), c('T-Mobile', 'flagged', 'Spam Likely'), c('Verizon', 'clear')], '2026-12-18')).toBe('flagged');
    expect(rep(id)).toBe('flagged');
    const items = Object.fromEntries(numberChecks(db, id).map((k) => [k.item, k]));
    expect(items.test_att).toMatchObject({ checked_on: '2026-12-18', result: 'ok' });
    expect(items.test_tmobile).toMatchObject({ result: 'problem', note: 'ARMOR test: flagged as spam ("Spam Likely")' });
    const audit = db.prepare("SELECT count(*) n FROM audit_log WHERE table_name = 'caller_number' AND row_id = ? AND action = 'update'").get(id) as any;
    expect(audit.n).toBe(1);
  });

  it('clear on all three: clear', () => {
    const { id } = addNumber(db, { number: '5745550101' });
    expect(recordSpamCheck(db, id, [c('AT&T', 'clear'), c('T-Mobile', 'clear'), c('Verizon', 'clear')])).toBe('clear');
  });

  it("a carrier that didn't connect isn't clear: investigating", () => {
    const { id } = addNumber(db, { number: '5745550102' });
    expect(recordSpamCheck(db, id, [c('AT&T', 'clear'), c('T-Mobile', 'not_connected'), c('Verizon', 'clear')])).toBe('investigating');
    expect(numberChecks(db, id).find((k) => k.item === 'test_tmobile')).toMatchObject({ result: 'problem', note: 'ARMOR test: did not connect' });
  });
});

describe('spam check routes', () => {
  let app: FastifyInstance;
  let calls: { name: string; args: any }[];
  let results: unknown;
  beforeEach(async () => {
    calls = [];
    results = { verdict: 'running', carriers: [], retry_after_seconds: 5, status_message: 'Calling AT&T' };
    const { client } = fakeArmor((name, args) => {
      calls.push({ name, args });
      if (name === 'start_number_check') return text({ message: 'Calling with a code' });
      if (name === 'confirm_number_check') return text({ set_id: SET, results_url: 'https://armor.test/r/1' });
      return text(results);
    });
    const t = tempDb();
    db = t.db;
    app = await buildApp({ db, config: t.c, token: TOKEN, armor: client });
    await app.ready();
  });
  const post = (url: string, payload: unknown = {}) => app.inject({ method: 'POST', url, headers: write, payload: payload as any });
  const get = (url: string) => app.inject({ url, headers: auth });

  it('starts by text unless you ask for the call; without Twilio set up it says so and ARMOR sends nothing', async () => {
    const { id } = addNumber(db, { number: '5745550100' });
    const r = await post(`/api/numbers/${id}/spam-check/start`);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/Twilio isn't set up/);
    expect(calls).toHaveLength(0);
  });

  it('start (by call), confirm, poll while running, then the result is saved', async () => {
    const { id } = addNumber(db, { number: '5745550100' });
    expect((await post(`/api/numbers/${id}/spam-check/start`, { method: 'call' })).statusCode).toBe(200);
    expect(calls[0]).toEqual({ name: 'start_number_check', args: { phone_number: '+15745550100', method: 'call' } });

    expect((await post(`/api/numbers/${id}/spam-check/confirm`, { code: 'abc' })).statusCode).toBe(400);
    const c = await post(`/api/numbers/${id}/spam-check/confirm`, { code: '12345' });
    expect(c.json()).toMatchObject({ set_id: SET, verdict: 'running' });

    const running = (await get(`/api/numbers/${id}/spam-check`)).json();
    expect(running).toMatchObject({ retry_after_seconds: 5, status_message: 'Calling AT&T', check: { verdict: 'running' } });

    results = { verdict: 'flagged', results_url: 'https://armor.test/r/1', carriers: [
      { carrier: 'AT&T', outcome: 'clear' }, { carrier: 'T-Mobile', outcome: 'flagged' }, { carrier: 'Verizon', outcome: 'flagged' }] };
    const done = (await get(`/api/numbers/${id}/spam-check`)).json();
    expect(done).toMatchObject({ reputation: 'flagged', check: { verdict: 'flagged', results_url: 'https://armor.test/r/1' } });
    const n = calls.length;
    // Finished: read from the saved check, ARMOR isn't asked again.
    expect((await get(`/api/numbers/${id}/spam-check`)).json().check.verdict).toBe('flagged');
    expect(calls.length).toBe(n);
    expect((await get('/api/numbers/spam-checks')).json()[id].verdict).toBe('flagged');
  });

  it('drops checks older than 14 days, and refuses retired numbers', async () => {
    const { id } = addNumber(db, { number: '5745550100' });
    setSetting(db, 'spam_checks', { [id]: { set_id: SET, started_at: '2020-01-01T00:00:00Z', verdict: 'clear', carriers: [], results_url: null, finished_at: null } });
    expect((await get('/api/numbers/spam-checks')).json()).toEqual({});
    await post(`/api/numbers/${id}`, { status: 'retired' });
    const r = await post(`/api/numbers/${id}/spam-check/start`, { method: 'call' });
    expect(r.statusCode).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('the code by text', () => {
  const TO = '+15745550100';
  const T0 = Date.parse('2026-12-18T13:20:00Z');
  const msg = (o: Partial<TwilioMessage>): TwilioMessage => ({ direction: 'inbound', from: '+18005550000', to: TO, body: 'Your ARMOR code is 48213', date_sent: new Date(T0 + 5000).toUTCString(), date_created: '', ...o });

  it('takes the newest inbound text to this number since the check started', () => {
    expect(codeInTexts([msg({})], TO, T0)).toBe('48213');
    expect(codeInTexts([msg({ direction: 'outbound-api' })], TO, T0)).toBeNull();
    expect(codeInTexts([msg({ to: '+15745559999' })], TO, T0)).toBeNull();
    expect(codeInTexts([msg({ date_sent: new Date(T0 - 60_000).toUTCString() })], TO, T0)).toBeNull();
    // Twilio's clock a little behind: still this check's text.
    expect(codeInTexts([msg({ date_sent: new Date(T0 - 10_000).toUTCString() })], TO, T0)).toBe('48213');
    expect(codeInTexts([msg({ body: 'Your ARMOR code is 77777' }), msg({})], TO, T0)).toBe('77777');
  });

  it("TwilioApi.messagesTo asks for this number's texts", async () => {
    const urls: string[] = [];
    const api = new TwilioApi({ account_sid: 'AC1', api_key_sid: 'SK1', api_key_secret: 's' }, (async (url: string) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => ({ messages: [msg({})] }) };
    }) as any);
    expect(await api.messagesTo(TO)).toHaveLength(1);
    expect(urls[0]).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json?To=%2B15745550100&PageSize=20');
  });

  const quiet = { info: () => {}, warn: () => {} };
  const until = async (f: () => boolean) => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(f()).toBe(true);
  };

  it('texts the code, reads it, and starts the test by itself', async () => {
    const { id } = addNumber(db, { number: '5745550100' });
    const tools: { name: string; args: any }[] = [];
    const { client } = fakeArmor((name, args) => {
      tools.push({ name, args });
      return text(name === 'confirm_number_check' ? { set_id: SET } : { message: 'sent' });
    });
    let inbox: TwilioMessage[] = [];
    const w = new SpamTextWatcher(db, client, async () => inbox, quiet, 5, 5_000);
    expect(await w.start(id)).toMatchObject({ phase: 'waiting' });
    expect(tools[0]).toEqual({ name: 'start_number_check', args: { phone_number: TO, method: 'sms' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(tools).toHaveLength(1);
    inbox = [msg({ date_sent: new Date().toUTCString(), body: 'ARMOR: your code is 5 1 9 0 3' })];
    await until(() => w.status(id) === null);
    expect(tools[1]).toEqual({ name: 'confirm_number_check', args: { phone_number: TO, code: '51903' } });
    w.stop();
  });

  it('no text in time: says so, so the dialog offers the call', async () => {
    const { id } = addNumber(db, { number: '5745550100' });
    const { client } = fakeArmor(() => text({ message: 'sent' }));
    const w = new SpamTextWatcher(db, client, async () => [], quiet, 5, 30);
    await w.start(id);
    await until(() => w.status(id)?.phase === 'no_text');
    w.stop();
  });

  it('stop() ends a wait: nothing is read after', async () => {
    const { id } = addNumber(db, { number: '5745550100' });
    const { client } = fakeArmor(() => text({ message: 'sent' }));
    let reads = 0;
    const w = new SpamTextWatcher(db, client, async () => (reads++, []), quiet, 5, 5_000);
    await w.start(id);
    w.stop();
    const at = reads;
    await new Promise((r) => setTimeout(r, 30));
    expect(reads).toBe(at);
  });
});
