import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { tempDb, sampleCsv } from '../helpers.js';
import { parseSpreadsheet } from '../../src/server/domain/spreadsheet.js';
import { suggestMapping } from '../../src/server/domain/mapping.js';
import { commitImport } from '../../src/server/domain/importer.js';
import { logManualCall } from '../../src/server/domain/calls.js';
import { analytics, todayLeads, type ReportFilter } from '../../src/server/domain/reports.js';
import { matchingLeadIds, toLeadFilter } from '../../src/server/domain/callList.js';
import { neverDialOf, setLeadNeverDial } from '../../src/server/domain/tags.js';
import { buildApp } from '../../src/server/http/app.js';
import type { DB } from '../../src/server/db/connection.js';
import { uuidv7 } from '../../src/server/ids.js';

// The Analytics page, the leads behind the top bar's numbers, the order leads go onto the call list in, and the
// "Never dial" tick. Synthetic leads only.

const TOKEN = 'test-token-0123456789abcdef0123456789abcdef';
const auth = { host: '127.0.0.1:5170', cookie: `mpcrm_session=${TOKEN}` };
const write = { ...auth, origin: 'http://127.0.0.1:5170' };

let db: DB;
let app: FastifyInstance;
let id: Record<string, string>;
const HEADERS = ['Lead Name', 'Phone', 'City', 'State', 'Zip', 'County'];
const ROWS = [
  ['Amy One', '(260) 555-0101', 'Fort Wayne', 'IN', '46802', 'Allen'],
  ['Ben Two', '(260) 555-0102', 'Fort Wayne', 'IN', '46802', 'Allen'],
  ['Cal Three', '(260) 555-0103', 'Auburn', 'IN', '46706', 'DeKalb'],
  ['Dee Four', '(317) 555-0104', 'Indianapolis', 'IN', '46204', 'Marion'],
];
const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const log = (lead: string, outcome: string, extra: Record<string, unknown> = {}) =>
  logManualCall(db, { lead_id: id[lead]!, idempotency_key: uuidv7(), outcome_code: outcome, occurred_at: ago(30), ...extra } as any);
const range = (): ReportFilter => ({ from: new Date(Date.now() - 2 * 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString(), tz });

beforeEach(async () => {
  const t = tempDb();
  db = t.db;
  const parsed = await parseSpreadsheet(sampleCsv(ROWS, HEADERS), 'a.csv');
  const sheet = parsed.sheets[0]!;
  commitImport(db, parsed, sheet, suggestMapping(sheet.headers), { name: 'November' });
  id = Object.fromEntries((db.prepare('SELECT id, first_name FROM lead').all() as any[]).map((r) => [r.first_name, r.id]));
  db.prepare("UPDATE lead SET lead_type = 'B'").run();
  db.prepare("UPDATE lead SET lead_type = 'C' WHERE first_name = 'Dee'").run();
  app = await buildApp({ db, config: t.c, token: TOKEN });
});

describe('analytics', () => {
  // The calls are minutes apart and all on one day: at 2 PM, so a run just after midnight doesn't split them across two.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(new Date().setHours(14, 0, 0, 0)));
  });
  afterEach(() => vi.useRealTimers());

  it('converts by lead type for the dates, with show and close rate and how far ahead appointments were booked', () => {
    log('Amy', 'no_answer', { dial_count: 3, occurred_at: ago(90) });
    // Amy: Onspot, sold on the call.
    const now = new Date();
    log('Amy', 'appointment', { appointment_for: `${localDay(now)}T${pad(now.getHours())}:${pad(now.getMinutes())}`, on_the_spot: true });
    log('Amy', 'appt_sale', { occurred_at: ago(10) });
    log('Ben', 'no_appt');
    // Dee: booked today, no-show today.
    log('Dee', 'appointment');
    log('Dee', 'appt_no_show', { occurred_at: ago(5) });
    const r = analytics(db, range());
    const b = r.by_type.find((t) => t.key === 'B')!;
    expect(b).toMatchObject({ leads_called: 2, dials: 5, reached: 2, booked: 1, booked_per_reached: 0.5, sat: 1, sold: 1, show_rate: 1, close_rate: 1, never_called: 1 });
    expect(r.by_type.find((t) => t.key === 'C')).toMatchObject({ booked: 1, no_show: 1, show_rate: 0 });
    expect(r.all_types).toMatchObject({ leads_called: 3, booked: 2, sat: 1, no_show: 1, show_rate: 0.5 });
    expect(r.appointments).toMatchObject({ appointments: 2, sat: 1, no_show: 1, sold: 1 });
    expect(r.appointments.by_lead_time.map((t) => [t.key, t.appointments])).toEqual([['onspot', 1], ['same_day', 1]]);
    // One day, every call and result on it.
    expect(r.days).toEqual([expect.objectContaining({ day: localDay(new Date()), dials: 6, calls: 4, pickups: 3, appts_set: 2, sat: 1, no_show: 1, sales: 1 })]);
    expect(r.best_time.overall).toMatchObject({ attempts: 4, contacts: 3, appointments: 2 });
  });

  it('follows the lead type picked, and leaves out dates outside the range', async () => {
    log('Amy', 'appointment');
    log('Dee', 'no_answer');
    log('Cal', 'no_answer', { occurred_at: new Date(Date.now() - 10 * 86_400_000).toISOString() });
    expect(analytics(db, { ...range(), leadType: 'C' }).activity).toMatchObject({ attempts: 1, appointments: 0 });
    expect(analytics(db, range()).activity).toMatchObject({ attempts: 2, appointments: 1 });
    const f = range();
    const q = `from=${encodeURIComponent(f.from)}&to=${encodeURIComponent(f.to)}&tz=${encodeURIComponent(tz)}&lead_type=B`;
    const res = await app.inject({ url: `/api/analytics?${q}`, headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().by_type.map((t: { key: string }) => t.key)).toEqual(['B']);
  });
});

describe('the top bar\'s numbers', () => {
  it('lists the leads behind each one, latest first', async () => {
    log('Amy', 'no_answer', { occurred_at: ago(50) });
    log('Ben', 'no_appt', { occurred_at: ago(40) });
    log('Cal', 'appointment', { occurred_at: ago(20) });
    log('Cal', 'appt_sat_no_sale', { occurred_at: ago(10) });
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 86_400_000).toISOString();
    const day = localDay(new Date());
    const names = (m: Parameters<typeof todayLeads>[4]) => todayLeads(db, from, to, day, m).map((l) => l.name);
    expect(names('dials')).toEqual(['Cal Three', 'Ben Two', 'Amy One']);
    expect(names('pickups')).toEqual(['Cal Three', 'Ben Two']);
    expect(names('appts_set')).toEqual(['Cal Three']);
    expect(names('sat')).toEqual(['Cal Three']);
    expect(names('sales')).toEqual([]);
    const res = await app.inject({ url: `/api/stats/today/leads?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&day=${day}&measure=pickups`, headers: auth });
    expect(res.json().map((l: { lead_id: string }) => l.lead_id)).toEqual([id.Cal, id.Ben]);
  });
});

describe('the order leads go on the call list', () => {
  it('puts the ones called longest ago first (never called first of all), or any other order picked', async () => {
    log('Amy', 'no_answer', { occurred_at: ago(10) });
    log('Ben', 'no_answer', { occurred_at: ago(300) });
    log('Cal', 'no_answer', { occurred_at: ago(100) });
    const order = (o?: string) => matchingLeadIds(db, toLeadFilter({ status: 'all', order: o } as any)).map((x) => Object.keys(id).find((k) => id[k] === x));
    expect(order('called_oldest')).toEqual(['Dee', 'Ben', 'Cal', 'Amy']);
    expect(order('called_newest')).toEqual(['Amy', 'Cal', 'Ben', 'Dee']);
    // Left out, adding every match keeps import order, as before.
    expect(order()).toEqual(['Amy', 'Ben', 'Cal', 'Dee']);
    const res = await app.inject({ method: 'POST', url: '/api/call-list/add-matching', headers: write, payload: { status: 'all', order: 'called_oldest' } });
    expect(res.json()).toMatchObject({ added: 4 });
    const list = (await app.inject({ url: '/api/call-list', headers: auth })).json();
    expect(list.items.map((i: { lead_id: string }) => i.lead_id)).toEqual([id.Dee, id.Ben, id.Cal, id.Amy]);
  });
});

describe('the Never dial tick', () => {
  it('puts the lead off the list and dialing, and takes every never-dial tag off when unticked', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/leads/${id.Amy}/never-dial`, headers: write, payload: { on: true } });
    expect(res.json().never_dial).toMatchObject({ tag: 'Never dial' });
    const add = await app.inject({ method: 'POST', url: '/api/call-list', headers: write, payload: { lead_ids: [id.Amy] } });
    expect(add.json()).toMatchObject({ added: 0, skipped: [expect.objectContaining({ lead_id: id.Amy })] });
    expect(setLeadNeverDial(db, id.Amy!, false)).toBeNull();
    expect(neverDialOf(db, [id.Amy!]).size).toBe(0);
  });
});
