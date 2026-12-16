import { stepFormula, type FunnelStep } from '../../shared/funnel.js';
import { funnelFormulaCounts, loadFunnelSteps } from './funnel.js';
import * as z from 'zod/v4';
import type { DB } from '../db/connection.js';
import { AGE_BANDS, ageBand, leadAgeDays } from '../../shared/leadAge.js';
import type { BestTimes } from '../../shared/bestTime.js';
import { LEAD_NAME, CURRENT_OUTCOME } from '../db/sql.js';
import { getSetting, setSetting } from '../core/settings.js';
import { groupWhere, type GroupFilter } from './groupFilter.js';
import { BOOKED_CODES, outcomeDef } from '../../shared/outcomes.js';
import { callableSql } from './callable.js';
import { sqlCodes } from '../db/outcomeCodes.js';
import { DomainError } from '../core/errors.js';
import { loadCallingSettings } from './callingSettings.js';
import { bulkOfBatch } from './importHistory.js';
import { callsAskingObjections, objectionCounts } from './objections.js';
import { textSection } from './texts.js';
import { appointmentCounts, appointmentsOnDays, hasAppointments, type ApptRow } from './unitrustAppointments.js';
import { APPT_RESULTS } from '../../shared/appointments.js';
import type { GoalDay } from '../../shared/streak.js';
import { commissionByLead, hasPolicies, listPolicies, productsNeedingRules, type PolicyView } from './policies.js';
import { hasRules, policyStage } from '../../shared/policies.js';

// Reports. Every number is computed from a group of rows (calls or leads), and the same group answers
// "show me the calls behind this number", so a total and its drill-down can never disagree.
//
// - Activity, by hour and by county use the date range. Activity and by hour leave out calls imported from a
//   spreadsheet's Status column, since their real time isn't known; by county includes them.
// - Local vs out-of-area caller ID uses the date range.
// - Best time to call uses the date range too, in the lead's own time.
// - Batches and benchmarks are all-time, for the leads in your county / area-code filter.
// - Analytics (`analytics`) is the page: activity, caller ID, lead types, best time, appointments and the trend, all
//   for the date range. The Excel and JSON exports still carry every section.
// - Calls count only first calls. Appointment calls (the Appointment side of the Calling screen) are counted in the
//   appointments section instead, so dials and pickups keep meaning first calls.

export interface ReportFilter {
  from: string;
  to: string;
  /** Your time zone, for "by hour". */
  tz: string;
  counties?: string[];
  areaCodes?: string[];
  /** Only leads of this type ('' for leads with no type); left out, every type. */
  leadType?: string;
}

/** The county, area-code and lead-type filter over a lead aliased `l`. */
function reportWhere(f: ReportFilter): { sql: string; params: Record<string, unknown> } {
  const g = groupWhere('l.county_key', f);
  if (f.leadType === undefined) return g;
  return { sql: `${g.sql} AND coalesce(l.lead_type, '') = @rf_type`, params: { ...g.params, rf_type: f.leadType } };
}

interface CallRow {
  id: string;
  /** When the lead called in (UTC), for its age at the time of the call. */
  callin_at: string | null;
  lead_id: string;
  requested_at: string;
  time_known: number;
  dial_count: number;
  talk_seconds: number | null;
  started_at: string | null;
  ended_at: string | null;
  outcome_code: string | null;
  outcome_label: string | null;
  contact: number;
  /** Ticked "Do not call". */
  do_not_call: number;
  left_voicemail: number;
  outcome_group: string | null;
  from_label: string | null;
  county_key: string | null;
  county: string | null;
  state: string | null;
  lead_type: string | null;
  batch_id: string;
  time_zone: string | null;
  lead_name: string;
  to_e164: string;
  from_e164: string | null;
  channel: string;
  batch_name: string;
}

interface LeadRow {
  lead_id: string;
  /** 1 when the lead can be called (domain/callable.ts). */
  callable: number;
  lead_name: string;
  phone_e164: string | null;
  county_key: string | null;
  county: string | null;
  state: string | null;
  lead_type: string | null;
  price_cents: number | null;
  batch_id: string;
  batch_name: string;
  status: string | null;
  attempts_total: number;
  reached: boolean;
  booked: boolean;
  /** Sat for an appointment (sat no sale, prezi or sale), from Unitrust or the Appointment side. */
  sat: boolean;
  sold: boolean;
  called_back_at: string | null;
  /** Advance on this lead's paid policies, in cents (policies whose product has its comp rules set). */
  commission: number;
  /** The same for its submitted policies not paid yet: an estimate, not in profit. */
  pending: number;
}

type CallMetric = 'attempts' | 'dials' | 'leads_called' | 'contacts' | 'conversations' | 'talk_minutes' | 'appointments' | 'callbacks' | 'bad_numbers';
type LeadMetric = 'leads' | 'cost' | 'never_called' | 'reached' | 'booked' | 'sat' | 'sold' | 'called_back' | 'commission' | 'pending';

const CALL_METRICS: Record<CallMetric, { pred: (c: CallRow) => boolean; val: (cs: CallRow[]) => number }> = {
  attempts: { pred: () => true, val: (cs) => cs.length },
  dials: { pred: () => true, val: (cs) => cs.reduce((n, c) => n + c.dial_count, 0) },
  leads_called: { pred: () => true, val: (cs) => new Set(cs.map((c) => c.lead_id)).size },
  contacts: { pred: (c) => c.contact === 1, val: (cs) => cs.length },
  conversations: { pred: (c) => (c.talk_seconds ?? 0) >= 120, val: (cs) => cs.length },
  talk_minutes: { pred: (c) => (c.talk_seconds ?? 0) > 0, val: (cs) => Math.round(cs.reduce((n, c) => n + (c.talk_seconds ?? 0), 0) / 60) },
  appointments: { pred: (c) => !!outcomeDef(c.outcome_code)?.apptSet, val: (cs) => cs.length },
  callbacks: { pred: (c) => !!outcomeDef(c.outcome_code)?.callback, val: (cs) => cs.length },
  bad_numbers: { pred: (c) => c.outcome_group === 'invalid', val: (cs) => cs.length },
};
const LEAD_METRICS: Record<LeadMetric, { pred: (l: LeadRow) => boolean; val: (ls: LeadRow[]) => number }> = {
  leads: { pred: () => true, val: (ls) => ls.length },
  cost: { pred: () => true, val: (ls) => ls.reduce((n, l) => n + (l.price_cents ?? 0), 0) },
  never_called: { pred: (l) => l.attempts_total === 0, val: (ls) => ls.length },
  reached: { pred: (l) => l.reached, val: (ls) => ls.length },
  booked: { pred: (l) => l.booked, val: (ls) => ls.length },
  sat: { pred: (l) => l.sat, val: (ls) => ls.length },
  sold: { pred: (l) => l.sold, val: (ls) => ls.length },
  called_back: { pred: (l) => l.called_back_at != null, val: (ls) => ls.length },
  commission: { pred: (l) => l.commission > 0, val: (ls) => ls.reduce((n, l) => n + l.commission, 0) },
  pending: { pred: (l) => l.pending > 0, val: (ls) => ls.reduce((n, l) => n + l.pending, 0) },
};

function callMetrics(cs: CallRow[], keys: CallMetric[]) {
  return Object.fromEntries(keys.map((k) => [k, CALL_METRICS[k].val(cs.filter(CALL_METRICS[k].pred))])) as Record<CallMetric, number>;
}
function leadMetrics(ls: LeadRow[], keys: LeadMetric[]) {
  return Object.fromEntries(keys.map((k) => [k, LEAD_METRICS[k].val(ls.filter(LEAD_METRICS[k].pred))])) as Record<LeadMetric, number>;
}
const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

// ---------- targets (from the IMO flier; editable) ----------

export const ReportTargets = z.object({
  /** Appointments booked per lead reached, by lead type. */
  booked_per_contact: z.record(z.string(), z.number().min(0).max(1)).default({
    'FE-A': 0.8, 'CI-A': 0.8, 'DM-A': 0.8, 'CI-A1': 0.25, 'CI-AA': 0.25, 'DM-AA': 0.25, B: 0.2, C: 0.125, D: 0.1,
  }),
  /** Of the appointments that happened or didn't, how many sat (the flier: 4 of 5). */
  show_rate: z.number().min(0).max(1).default(0.8),
  /** Of the ones that sat, how many bought (the flier: 1 of 2). */
  close_rate: z.number().min(0).max(1).default(0.5),
});
export type ReportTargets = z.infer<typeof ReportTargets>;
const TARGETS = 'report_targets';

export function loadTargets(db: DB): ReportTargets {
  const r = ReportTargets.safeParse(getSetting(db, TARGETS) ?? {});
  return r.success ? r.data : ReportTargets.parse({});
}
export function saveTargets(db: DB, input: unknown): ReportTargets {
  const t = ReportTargets.parse(input);
  setSetting(db, TARGETS, t);
  return t;
}

// ---------- loading ----------

function loadCalls(db: DB, f: ReportFilter, range: boolean): CallRow[] {
  const g = reportWhere(f);
  return db
    .prepare(
      `SELECT c.id, c.lead_id, c.requested_at, c.started_at, c.ended_at, c.time_known, c.dial_count, c.talk_seconds, c.to_e164, c.from_e164, c.channel, c.left_voicemail,
              o.outcome_code, oc.label outcome_label, coalesce(oc.counts_as_human_contact, 0) contact, coalesce(o.do_not_call, 0) do_not_call, oc.grp outcome_group, n.label from_label,
              l.county_key, l.county, l.state, l.lead_type, l.batch_id, l.time_zone, l.callin_at, b.name batch_name,
              ${LEAD_NAME} lead_name
       FROM call c JOIN lead l ON l.id = c.lead_id JOIN import_batch b ON b.id = l.batch_id
       LEFT JOIN call_outcome o ON o.call_id = c.id AND ${CURRENT_OUTCOME}
       LEFT JOIN outcome_code oc ON oc.code = o.outcome_code
       LEFT JOIN caller_number n ON n.id = c.from_number_id
       WHERE c.initiation_result = 'accepted' AND c.voided_at IS NULL AND coalesce(oc.kind, 'first_call') = 'first_call' AND ${g.sql}
         ${range ? 'AND c.requested_at >= @from AND c.requested_at < @to' : ''}
       ORDER BY c.requested_at`,
    )
    .all({ ...g.params, ...(range ? { from: f.from, to: f.to } : {}) }) as CallRow[];
}

function loadLeads(db: DB, f: ReportFilter, calls: CallRow[]): LeadRow[] {
  const g = reportWhere(f);
  const rows = db
    .prepare(
      `SELECT l.id lead_id, ${LEAD_NAME} lead_name, l.phone_e164,
              l.county_key, l.county, l.state, l.lead_type, l.price_cents, l.batch_id, b.name batch_name,
              s.status, coalesce(s.attempts_total, 0) attempts_total, cb.at called_back_at,
              CASE WHEN ${callableSql(db)} THEN 1 ELSE 0 END callable
       FROM lead l JOIN import_batch b ON b.id = l.batch_id LEFT JOIN lead_state s ON s.lead_id = l.id
       LEFT JOIN lead_called_back cb ON cb.lead_id = l.id
       WHERE ${g.sql} ORDER BY b.imported_at, l.created_at`,
    )
    .all(g.params) as Omit<LeadRow, 'reached' | 'booked' | 'sat' | 'sold' | 'commission' | 'pending'>[];
  const callsBy = groupBy(calls, (c) => c.lead_id);
  // How each lead's appointments went, all time.
  const appts = hasAppointments(db) ? groupBy(appointmentsOnDays(db, '0000-01-01', '9999-12-31', g), (a) => a.lead_id) : new Map<string, ApptRow[]>();
  const reachedStep = (l: { lead_id: string }, step: 'sat' | 'sales') =>
    (appts.get(l.lead_id) ?? []).some((a) => a.outcome !== 'pending' && APPT_RESULTS[a.outcome].funnel.includes(step));
  const money = hasPolicies(db) ? commissionByLead(listPolicies(db)) : new Map<string, { commission: number; pending: number }>();
  return rows.map((l) => {
    const cs = callsBy.get(l.lead_id) ?? [];
    // Booked: a call ended with "appointment set" (older history may say sat or sold, which also means it was booked).
    const booked = cs.some((c) => c.outcome_code != null && BOOKED_CODES.has(c.outcome_code));
    const m = money.get(l.lead_id);
    return {
      ...l, reached: cs.some((c) => c.contact === 1), booked, sat: reachedStep(l, 'sat'), sold: reachedStep(l, 'sales'),
      commission: m?.commission ?? 0, pending: m?.pending ?? 0,
    };
  });
}

// ---------- local time helpers ----------

const fmts = new Map<string, Intl.DateTimeFormat>();
const PARTS: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit', hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit' };
function localParts(iso: string, tz: string | null | undefined, fallback: string): { hour: number; weekday: number; date: string; time: string } {
  const zone = tz || fallback;
  let f = fmts.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: zone, ...PARTS });
    } catch {
      f = new Intl.DateTimeFormat('en-US', { timeZone: fallback, ...PARTS });
    }
    fmts.set(zone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  const hour = Number(p.hour ?? 0) % 24;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday ?? 'Sun');
  return { hour, weekday, date: `${p.year}-${p.month}-${p.day}`, time: `${String(hour).padStart(2, '0')}:${p.minute}` };
}

/** A call's "weekday:hour" in the lead's own time (your time when the lead's zone isn't known). */
const bestKey = (c: CallRow, tz: string) => {
  const p = localParts(c.requested_at, c.time_zone, tz);
  return `${p.weekday}:${p.hour}`;
};

/**
 * Attempts and pickups by the lead's local weekday and hour, all time, for "Best time first" on the call list.
 * The call list asks for these after every save and skip, and working them out reads every call ever made, so the
 * answer is kept until a call is added, voided or given a new outcome (or for an hour, which covers a lead's time zone
 * being edited).
 */
export function bestTimes(db: DB, tz: string, now = Date.now()): BestTimes {
  const sig = JSON.stringify(
    db.prepare(`SELECT (SELECT count(*) FROM call) calls, (SELECT count(*) FROM call WHERE voided_at IS NOT NULL) voided,
                       (SELECT max(rowid) FROM call_outcome) outcomes`).get(),
  );
  const byTz = bestTimesKept.get(db) ?? new Map<string, { sig: string; at: number; value: BestTimes }>();
  bestTimesKept.set(db, byTz);
  const kept = byTz.get(tz);
  if (kept && kept.sig === sig && now - kept.at < BEST_TIMES_KEEP_MS) return kept.value;
  const value = countBestTimes(db, tz);
  byTz.set(tz, { sig, at: now, value });
  return value;
}
const BEST_TIMES_KEEP_MS = 3600_000;
const bestTimesKept = new WeakMap<DB, Map<string, { sig: string; at: number; value: BestTimes }>>();

function countBestTimes(db: DB, tz: string): BestTimes {
  const out: BestTimes = {};
  for (const c of loadCalls(db, { from: '', to: '', tz }, false)) {
    if (c.time_known === 0) continue;
    const t = (out[bestKey(c, tz)] ??= { attempts: 0, pickups: 0 });
    t.attempts++;
    if (c.contact) t.pickups++;
  }
  return out;
}

// ---------- building ----------

interface Group {
  key: string;
  calls: CallRow[];
  leads: LeadRow[];
}

const ACTIVITY: CallMetric[] = ['dials', 'attempts', 'leads_called', 'contacts', 'conversations', 'talk_minutes', 'appointments', 'callbacks', 'bad_numbers'];
const HOURLY: CallMetric[] = ['dials', 'attempts', 'contacts', 'appointments'];
const COUNTY_CALLS: CallMetric[] = ['dials', 'attempts', 'contacts', 'appointments'];
const CALLER_MATCH: CallMetric[] = ['dials', 'attempts', 'leads_called', 'contacts', 'appointments', 'callbacks'];
const CALLER_MATCH_ORDER = ['local', 'out_of_area', 'unknown'] as const;
type CallerMatch = (typeof CALLER_MATCH_ORDER)[number];

const areaCode = (e164: string | null | undefined) => (e164 && /^\+1\d{10}$/.test(e164) ? e164.slice(2, 5) : null);

/**
 * Was the caller ID local to the lead? Local means its area code is one you set for the lead's county
 * (Settings); for a county with none set, the lead's own area code. Unknown when no caller ID was recorded.
 */
function callerMatch(c: CallRow, countyCodes: Map<string, Set<string>>): CallerMatch {
  const from = areaCode(c.from_e164);
  if (!from) return 'unknown';
  const codes = (c.county_key && countyCodes.get(c.county_key)) || new Set([areaCode(c.to_e164)].filter(Boolean) as string[]);
  return codes.has(from) ? 'local' : 'out_of_area';
}
function loadCountyCodes(db: DB) {
  const countyCodes = new Map<string, Set<string>>();
  for (const r of db.prepare('SELECT county_key, area_code FROM county_area_code').all() as { county_key: string; area_code: string }[]) {
    const set = countyCodes.get(r.county_key) ?? new Set<string>();
    set.add(r.area_code);
    countyCodes.set(r.county_key, set);
  }
  return countyCodes;
}
const BATCH_LEADS: LeadMetric[] = ['leads', 'cost', 'never_called', 'reached', 'booked', 'sat', 'sold', 'commission', 'pending'];
const TYPE_LEADS: LeadMetric[] = [...BATCH_LEADS, 'called_back'];
const TYPE_CALLS: CallMetric[] = ['dials', 'attempts', 'contacts', 'appointments', 'bad_numbers'];

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const xs = m.get(k);
    if (xs) xs.push(x);
    else m.set(k, [x]);
  }
  return m;
}

/** All the groups behind the report, by section. Used for both the numbers and the drill-downs. */
function buildGroups(db: DB, f: ReportFilter) {
  const inRange = loadCalls(db, f, true);
  const all = loadCalls(db, f, false);
  const leads = loadLeads(db, f, all);
  const timed = inRange.filter((c) => c.time_known !== 0);

  const activity: Group = { key: 'all', calls: timed, leads: [] };
  const hours = groupBy(timed, (c) => String(localParts(c.requested_at, f.tz, f.tz).hour));
  const hourGroups: Group[] = [...hours].map(([k, cs]) => ({ key: k, calls: cs, leads: [] })).sort((a, b) => +a.key - +b.key);

  const allTimed = all.filter((c) => c.time_known !== 0);
  const bestGroups = bestGroupsOf(timed, f.tz);

  // All-time, by how old the lead was when you called it.
  const byAge = groupBy(allTimed, (c) => ageBand(leadAgeDays(c.callin_at, c.requested_at)) ?? 'unknown');
  const ageGroups: Group[] = [...AGE_BANDS.map((b) => b.key), 'unknown'].filter((k) => byAge.has(k)).map((k) => ({ key: k, calls: byAge.get(k)!, leads: [] }));

  const countyCalls = groupBy(inRange, (c) => c.county_key ?? '');
  const countyLeads = groupBy(leads, (l) => l.county_key ?? '');
  const countyKeys = [...new Set([...countyCalls.keys(), ...countyLeads.keys()])];
  const countyGroups: Group[] = countyKeys.map((k) => ({ key: k, calls: countyCalls.get(k) ?? [], leads: countyLeads.get(k) ?? [] }));

  const batchLeads = groupBy(leads, (l) => l.batch_id);
  const allByBatch = groupBy(all, (c) => c.batch_id);
  const batchGroups: Group[] = [...batchLeads].map(([k, ls]) => ({ key: k, calls: allByBatch.get(k) ?? [], leads: ls }));

  const typeLeads = groupBy(leads, (l) => l.lead_type ?? '');
  const allByType = groupBy(all, (c) => c.lead_type ?? '');
  const typeGroups: Group[] = [...typeLeads].map(([k, ls]) => ({ key: k, calls: allByType.get(k) ?? [], leads: ls }));

  const countyCodes = loadCountyCodes(db);
  const byMatch = groupBy(inRange, (c) => callerMatch(c, countyCodes));
  // Leads that called you back in these dates count under the caller ID of your last call to them before that.
  const callsByLead = groupBy(all, (c) => c.lead_id);
  const backByMatch = groupBy(
    leads.filter((l) => l.called_back_at && l.called_back_at >= f.from && l.called_back_at < f.to),
    (l) => {
      const last = (callsByLead.get(l.lead_id) ?? []).filter((c) => c.requested_at <= l.called_back_at!).at(-1);
      return last ? callerMatch(last, countyCodes) : 'unknown';
    },
  );
  const callerGroups: Group[] = CALLER_MATCH_ORDER.filter((k) => byMatch.has(k) || backByMatch.has(k))
    .map((k) => ({ key: k, calls: byMatch.get(k) ?? [], leads: backByMatch.get(k) ?? [] }));

  return { leads, activity, hourGroups, bestGroups, ageGroups, countyGroups, batchGroups, typeGroups, callerGroups, allCalls: all, timedCount: timed.length, untimedInRange: inRange.length - timed.length };
}

/**
 * Timed calls put together by the lead's own time: each weekday and hour ("3:18"), each weekday over all its hours
 * ("day:3"), each hour over all days ("hour:18"), and every call ("all").
 */
function bestGroupsOf(calls: CallRow[], tz: string): Group[] {
  const best = groupBy(calls, (c) => bestKey(c, tz));
  const bestDays = groupBy(calls, (c) => `day:${bestKey(c, tz).split(':')[0]}`);
  const bestHours = groupBy(calls, (c) => `hour:${bestKey(c, tz).split(':')[1]}`);
  return [...best, ...bestDays, ...bestHours, ['all', calls] as [string, CallRow[]]].map(([k, cs]) => ({ key: k, calls: cs, leads: [] }));
}

/**
 * Best time to call: the pickup rate (pickups / calls) and appointments per call over your calls in the dates, at
 * each weekday and hour, each weekday, and each hour, in the lead's own time. Every weekday is listed, with 0 calls
 * when you've made none on it.
 */
function bestTimeReport(groups: Group[], untimed: number, tz: string, minCalls: number) {
  const by = new Map(groups.map((g) => [g.key, g.calls]));
  const line = (key: string, cs: CallRow[] = by.get(key) ?? []) => {
    const m = callMetrics(cs, ['attempts', 'contacts', 'appointments']);
    // How many different dates the calls fall on, so "62% over 5 Mondays" can be told from one busy Monday.
    const days = new Set(cs.map((c) => localParts(c.requested_at, c.time_zone, tz).date)).size;
    return { key, ...m, contact_rate: ratio(m.contacts, m.attempts), appt_rate: ratio(m.appointments, m.attempts), days };
  };
  return {
    overall: line('all'),
    by_weekday: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, ...line(`day:${weekday}`) })),
    by_hour: groups.filter((g) => g.key.startsWith('hour:')).map((g) => ({ hour: Number(g.key.slice(5)), ...line(g.key, g.calls) })).sort((a, b) => a.hour - b.hour),
    cells: groups.filter((g) => /^\d:\d+$/.test(g.key)).map((g) => {
      const [weekday, hour] = g.key.split(':').map(Number);
      return { weekday: weekday!, hour: hour!, ...line(g.key, g.calls) };
    }).sort((a, b) => a.weekday - b.weekday || a.hour - b.hour),
    /** Calls in the dates left out because their real time isn't known (recreated from a spreadsheet's Status column). */
    untimed_calls: untimed,
    /** Below this many calls, a rate says little (and the call list's "Best time first" uses a usual curve instead). */
    min_calls: minCalls,
  };
}

export function buildReport(db: DB, f: ReportFilter) {
  const g = buildGroups(db, f);
  const targets = loadTargets(db);
  const a = callMetrics(g.activity.calls, ACTIVITY);

  const countyInfo = new Map(
    (db.prepare('SELECT county_key, group_concat(area_code, \', \') codes FROM county_area_code GROUP BY county_key').all() as { county_key: string; codes: string }[])
      .map((r) => [r.county_key, r.codes]),
  );
  const batches = new Map(
    (db.prepare('SELECT id, name, file_name, imported_at FROM import_batch').all() as { id: string; name: string; file_name: string | null; imported_at: string }[])
      .map((b) => [b.id, b]),
  );
  const bulkOf = bulkOfBatch(db);
  const types = new Map((db.prepare('SELECT code, label FROM lead_type').all() as { code: string; label: string }[]).map((t) => [t.code, t.label]));

  const leadRatios = (m: Record<LeadMetric, number>) => ({
    cost_per_reached: ratio(m.cost, m.reached),
    cost_per_booked: ratio(m.cost, m.booked),
    cost_per_sale: ratio(m.cost, m.sold),
    /** Of the leads that sat for an appointment: how many bought. */
    close_rate: ratio(m.sold, m.sat),
    /** Paid commission less what the leads cost. */
    net: m.commission - m.cost,
  });

  return {
    filter: f,
    activity: {
      ...a,
      attempts_per_lead: ratio(a.attempts, a.leads_called),
      dials_per_contact: ratio(a.dials, a.contacts),
      untimed_calls: g.untimedInRange,
    },
    by_hour: g.hourGroups.map((h) => ({ hour: +h.key, ...callMetrics(h.calls, HOURLY) })),
    best_time: bestTimeReport(g.bestGroups, g.untimedInRange, f.tz, loadCallingSettings(db).best_time.min_calls),
    by_age: g.ageGroups.map((a) => {
      const m = callMetrics(a.calls, ['attempts', 'contacts', 'appointments']);
      return {
        key: a.key,
        label: AGE_BANDS.find((b) => b.key === a.key)?.label ?? 'No call-in date',
        ...m,
        contact_rate: ratio(m.contacts, m.attempts),
        booked_per_pickup: ratio(m.appointments, m.contacts),
      };
    }),
    by_county: g.countyGroups
      .map((c) => {
        const any = c.leads[0] ?? c.calls[0];
        return {
          key: c.key,
          name: any?.county ?? null,
          state: any?.state ?? null,
          area_codes: countyInfo.get(c.key) ?? '',
          leads: c.leads.length,
          ...callMetrics(c.calls, COUNTY_CALLS),
        };
      })
      .sort((x, y) => y.dials - x.dials || y.leads - x.leads),
    by_caller: g.callerGroups.map((c) => {
      const m = callMetrics(c.calls, CALLER_MATCH);
      return {
        key: c.key,
        ...m,
        called_back: c.leads.length,
        called_back_rate: ratio(c.leads.length, m.leads_called),
        contact_rate: ratio(m.contacts, m.attempts),
        appt_rate: ratio(m.appointments, m.attempts),
        appts_per_contact: ratio(m.appointments, m.contacts),
      };
    }),
    by_batch: g.batchGroups
      .map((b) => {
        const m = leadMetrics(b.leads, BATCH_LEADS);
        const info = batches.get(b.key);
        const typesIn = [...new Set(b.leads.map((l) => l.lead_type).filter(Boolean))];
        return {
          key: b.key,
          name: info?.name ?? '',
          file_name: info?.file_name ?? null,
          imported_at: info?.imported_at ?? null,
          lead_types: typesIn.join(', '),
          type_codes: [...new Set(b.leads.map((l) => l.lead_type ?? ''))],
          bulk_id: bulkOf.get(b.key) ?? null,
          left: b.leads.filter((l) => l.callable === 1).length,
          ...m,
          dials: CALL_METRICS.dials.val(b.calls),
          unpriced: b.leads.filter((l) => l.price_cents == null).length,
          ...leadRatios(m),
        };
      })
      .sort((x, y) => (y.imported_at ?? '').localeCompare(x.imported_at ?? '')),
    benchmarks: g.typeGroups
      .map((t) => {
        const m = leadMetrics(t.leads, TYPE_LEADS);
        const called = m.leads - m.never_called;
        return {
          key: t.key,
          label: t.key ? types.get(t.key) ?? t.key : 'No lead type',
          ...m,
          ...callMetrics(t.calls, TYPE_CALLS),
          dials_per_lead: ratio(CALL_METRICS.dials.val(t.calls), called),
          reached_rate: ratio(m.reached, called),
          booked_rate: ratio(m.booked, called),
          booked_per_reached: ratio(m.booked, m.reached),
          booked_target: targets.booked_per_contact[t.key] ?? null,
          ...leadRatios(m),
        };
      })
      .sort((x, y) => x.key.localeCompare(y.key)),
    targets,
    appointments: unitrustSection(db, f, types),
    funnel: funnelSection(db, f),
    profit: profitSection(db, f, g.leads, batches),
    objections: objectionSection(db, f, types),
    texts: textSection(db, f.from, f.to, f),
    weekly: weeklyRatios(db, f, g.allCalls, types),
  };
}

/** Adds days to a YYYY-MM-DD date. */
function addDay(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/**
 * This week and the 4 before it (Monday to Sunday, your time), whatever dates are on screen: appointments set per
 * pickup on first calls, overall and by lead type, and how the appointments on those days went (show and close rate).
 */
export function weeklyRatios(db: DB, f: ReportFilter, all: CallRow[], types: Map<string, string>, now = new Date()) {
  const today = localParts(now.toISOString(), f.tz, f.tz);
  const monday = addDay(today.date, -((today.weekday + 6) % 7));
  const starts = [0, 1, 2, 3, 4].map((w) => addDay(monday, -7 * w));
  const oldest = starts.at(-1)!;
  const calls = all.filter((c) => c.time_known !== 0).map((c) => ({ c, day: localParts(c.requested_at, f.tz, f.tz).date })).filter((x) => x.day >= oldest);
  const appts = appointmentsOnDays(db, oldest, addDay(monday, 6), reportWhere(f));
  const picks = (cs: CallRow[]) => {
    const pickups = cs.filter(CALL_METRICS.contacts.pred).length;
    const set = cs.filter(CALL_METRICS.appointments.pred).length;
    return { pickups, appointments: set, booked_per_pickup: ratio(set, pickups) };
  };
  const typeKeys = [...new Set(calls.map((x) => x.c.lead_type ?? ''))].sort();
  return {
    types: typeKeys.map((k) => ({ key: k, label: k ? types.get(k) ?? k : 'No lead type' })),
    weeks: starts.map((start) => {
      const end = addDay(start, 6);
      const inWeek = calls.filter((x) => x.day >= start && x.day <= end).map((x) => x.c);
      const a = appointmentCounts(appts.filter((r) => r.day >= start && r.day <= end));
      return {
        start,
        end,
        ...picks(inWeek),
        by_type: Object.fromEntries(typeKeys.map((k) => [k, picks(inWeek.filter((c) => (c.lead_type ?? '') === k))])),
        sat: a.sat, sold: a.sold, no_show: a.no_show, show_rate: a.show_rate, close_rate: a.close_rate,
      };
    }),
  };
}

/**
 * Profit for the dates: lead spend on batches imported in them, commission on policies paid in them (by Paid date),
 * and the estimate on policies applied for in them that aren't paid yet. Policies with no lead count too (as "No lead"),
 * unless a county or area-code filter is on. Policies whose product has no comp rules are counted, not added.
 */
function profitSection(db: DB, f: ReportFilter, leads: LeadRow[], batches: Map<string, { imported_at: string }>) {
  if (!hasPolicies(db)) return null;
  const fromDay = localParts(f.from, f.tz, f.tz).date;
  const toDay = localParts(new Date(Date.parse(f.to) - 1).toISOString(), f.tz, f.tz).date;
  const filtered = !!(f.counties?.length || f.areaCodes?.length);
  const inFilter = new Set(leads.map((l) => l.lead_id));
  const day = (d: string | null) => !!d && d >= fromDay && d <= toDay;
  const policies = listPolicies(db).filter((p) => (p.lead_id ? inFilter.has(p.lead_id) : !filtered));
  const paid = policies.filter((p) => p.stage === 'paid' && day(p.paid_on));
  const pending = policies.filter((p) => p.stage === 'pending' && day(p.applied_on));
  const sum = (ps: PolicyView[]) => ps.reduce((n, p) => n + (p.commission_cents ?? 0), 0);
  const spend = leads
    .filter((l) => {
      const at = batches.get(l.batch_id)?.imported_at;
      return !!at && at >= f.from && at < f.to;
    })
    .reduce((n, l) => n + (l.price_cents ?? 0), 0);
  const commission = sum(paid);
  const shown = [...paid, ...pending];
  return {
    lead_spend: spend,
    commission,
    pending: sum(pending),
    net: commission - spend,
    paid_policies: paid.length,
    pending_policies: pending.length,
    ap: paid.reduce((n, p) => n + (p.ap_cents ?? 0), 0),
    no_lead: sum(paid.filter((p) => !p.lead_id)),
    /** Policies here whose product is missing a comp rule (not added in), and products missing rules overall. */
    missing_rules: shown.filter((p) => !hasRules(p)).length,
    products_need_rules: productsNeedingRules(db),
    /** Policies here with no comp level to work from. */
    no_level: shown.filter((p) => p.level == null).length,
    unknown_statuses: [...new Set(shown.filter((p) => p.status && !policyStage(p.status).known).map((p) => p.status!))],
    rows: shown.slice(0, 500),
  };
}

/** Objections noted on calls in the range, in total and by lead type, with how many calls offered the chips. */
function objectionSection(db: DB, f: ReportFilter, types: Map<string, string>) {
  const rows = objectionCounts(db, f.from, f.to, f);
  if (!rows.length) return null;
  const asked = callsAskingObjections(db, f.from, f.to, f);
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r.by_type)))].sort();
  return {
    calls: asked.n,
    types: keys.map((k) => ({ key: k, label: k ? types.get(k) ?? k : 'No lead type', calls: asked.by_type[k] ?? 0 })),
    rows,
  };
}

/** Appointments on the days in the range (by the appointment's day, from Unitrust or logged here), overall and by lead type. */
/**
 * Your funnel steps for the report's dates and counties, top to bottom, the same numbers as the funnel graphic: first
 * calls in the dates, appointments on those days, and your formula steps over the log in the dates.
 */
function funnelSection(db: DB, f: ReportFilter) {
  const fromDay = localParts(f.from, f.tz, f.tz).date;
  const toDay = localParts(new Date(Date.parse(f.to) - 1).toISOString(), f.tz, f.tz).date;
  const st = todayStats(db, f.from, f.to, undefined, { from: fromDay, to: toDay }, f);
  const measure: Record<FunnelStep, number> = {
    dials: st.dials, leads_called: st.unique_leads, pickups: st.human_contacts, appts_set: st.appointments,
    sat: st.funnel?.sat ?? 0, prezis: st.funnel?.prezis ?? 0, sales: st.funnel?.sales ?? 0,
  };
  return st.steps.map((x) => ({
    id: x.id,
    name: x.name,
    formula: stepFormula(x.count),
    value: x.count.by === 'measure' ? measure[x.count.measure] : st.formula_counts[x.id] ?? 0,
  }));
}

function unitrustSection(db: DB, f: ReportFilter, types: Map<string, string>) {
  if (!hasAppointments(db)) return null;
  const fromDay = localParts(f.from, f.tz, f.tz).date;
  const toDay = localParts(new Date(Date.parse(f.to) - 1).toISOString(), f.tz, f.tz).date;
  const rows = appointmentsOnDays(db, fromDay, toDay, reportWhere(f));
  return {
    ...appointmentCounts(rows),
    /** Appointments set and run on the same call ("Run it now"), and the ones booked ahead, counted apart. */
    on_the_spot: appointmentCounts(rows.filter((r) => r.on_the_spot)),
    booked_ahead: appointmentCounts(rows.filter((r) => !r.on_the_spot)),
    by_type: [...groupBy(rows, (r) => r.lead_type ?? '')]
      .map(([k, rs]) => ({ key: k, label: k ? types.get(k) ?? k : 'No lead type', ...appointmentCounts(rs) }))
      .sort((x, y) => x.key.localeCompare(y.key)),
    rows: rows.slice(0, 500),
  };
}

// ---------- analytics (the page) ----------

/** How far ahead an appointment was booked: on the call itself (Onspot), the same day, the next day... */
export const LEAD_TIMES = [
  { key: 'onspot', label: 'Onspot (ran it on the call)', max: -1 },
  { key: 'same_day', label: 'Same day', max: 0 },
  { key: 'next_day', label: 'Next day', max: 1 },
  { key: '2_3', label: '2 to 3 days out', max: 3 },
  { key: '4_7', label: '4 to 7 days out', max: 7 },
  { key: '8_plus', label: '8 or more days out', max: Infinity },
  { key: 'unknown', label: 'Booked before the CRM', max: NaN },
] as const;

/** Days between two YYYY-MM-DD dates. */
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/**
 * The Analytics page for the dates (and counties, area codes and lead type): what you did (activity), local vs
 * out-of-area caller ID, conversion by lead type, best time to call, how appointments went (show rate by lead type and
 * by how far ahead they were booked), and each day's numbers for the trend chart. Calls are first calls with a real
 * time; appointments are the ones on days in the dates.
 */
export function analytics(db: DB, f: ReportFilter) {
  const g = buildGroups(db, f);
  const calls = g.activity.calls;
  const targets = loadTargets(db);
  const types = new Map((db.prepare('SELECT code, label FROM lead_type').all() as { code: string; label: string }[]).map((t) => [t.code, t.label]));
  const typeLabel = (k: string) => (k ? types.get(k) ?? k : 'No lead type');
  const fromDay = localParts(f.from, f.tz, f.tz).date;
  const toDay = localParts(new Date(Date.parse(f.to) - 1).toISOString(), f.tz, f.tz).date;
  const appts = hasAppointments(db) || calls.length ? appointmentsOnDays(db, fromDay, toDay, reportWhere(f)) : [];
  const a = callMetrics(calls, ACTIVITY);

  // Conversion by lead type: leads called in the dates, how many you reached and booked, and how their appointments
  // in the dates went. Never called is every lead of the type you haven't called yet, whatever the dates.
  const never = new Map((db.prepare(
    `SELECT coalesce(l.lead_type, '') k, COUNT(*) n FROM lead l JOIN lead_state s ON s.lead_id = l.id
     WHERE coalesce(s.attempts_total, 0) = 0 AND s.status <> 'dead' AND ${reportWhere(f).sql} GROUP BY k`,
  ).all(reportWhere(f).params) as { k: string; n: number }[]).map((r) => [r.k, r.n]));
  const typeRow = (key: string, cs: CallRow[], as: ApptRow[]) => {
    const m = callMetrics(cs, ['dials', 'attempts', 'leads_called', 'contacts', 'appointments']);
    const reached = new Set(cs.filter(CALL_METRICS.contacts.pred).map((c) => c.lead_id)).size;
    const booked = new Set(cs.filter(CALL_METRICS.appointments.pred).map((c) => c.lead_id)).size;
    const ap = appointmentCounts(as);
    return {
      key, ...m, reached, booked,
      reached_rate: ratio(reached, m.leads_called),
      booked_per_reached: ratio(booked, reached),
      booked_rate: ratio(booked, m.leads_called),
      dials_per_appt: ratio(m.dials, m.appointments),
      sat: ap.sat, sold: ap.sold, no_show: ap.no_show, appts_on_days: ap.appointments, show_rate: ap.show_rate, close_rate: ap.close_rate,
    };
  };
  const callsByType = groupBy(calls, (c) => c.lead_type ?? '');
  const apptsByType = groupBy(appts, (x) => x.lead_type ?? '');
  const typeKeys = [...new Set([...callsByType.keys(), ...apptsByType.keys()])].sort();
  const byType = typeKeys.map((k) => ({
    ...typeRow(k, callsByType.get(k) ?? [], apptsByType.get(k) ?? []),
    label: typeLabel(k), never_called: never.get(k) ?? 0, booked_target: targets.booked_per_contact[k] ?? null,
  }));

  // Appointments: by how far ahead they were booked (the latest Appt set call on or before the appointment's day).
  const setDays = groupBy(
    calls.concat(g.allCalls.filter((c) => c.time_known !== 0 && c.requested_at < f.from)).filter(CALL_METRICS.appointments.pred)
      .map((c) => ({ lead_id: c.lead_id, day: localParts(c.requested_at, f.tz, f.tz).date })),
    (x) => x.lead_id,
  );
  const leadTime = (x: ApptRow): (typeof LEAD_TIMES)[number]['key'] => {
    if (x.on_the_spot) return 'onspot';
    const set = (setDays.get(x.lead_id) ?? []).map((d) => d.day).filter((d) => d <= x.day).sort().at(-1);
    if (!set) return 'unknown';
    const n = daysBetween(set, x.day);
    return LEAD_TIMES.find((t) => n <= t.max)?.key ?? '8_plus';
  };
  const byLeadTime = groupBy(appts, leadTime);

  // Each day's numbers, for the trend chart (the page adds them up by week or month).
  const dayOf = (c: CallRow) => localParts(c.requested_at, f.tz, f.tz).date;
  const days = new Map<string, { day: string; dials: number; calls: number; pickups: number; appts_set: number; sat: number; no_show: number; prezis: number; sales: number }>();
  const dayRow = (day: string) => {
    let d = days.get(day);
    if (!d) days.set(day, (d = { day, dials: 0, calls: 0, pickups: 0, appts_set: 0, sat: 0, no_show: 0, prezis: 0, sales: 0 }));
    return d;
  };
  for (const c of calls) {
    const d = dayRow(dayOf(c));
    d.dials += c.dial_count;
    d.calls++;
    if (c.contact === 1) d.pickups++;
    if (CALL_METRICS.appointments.pred(c)) d.appts_set++;
  }
  for (const x of appts) {
    if (x.outcome === 'pending' || x.outcome === 'rescheduled') continue;
    const d = dayRow(x.day);
    const steps = APPT_RESULTS[x.outcome].funnel as readonly string[];
    if (x.outcome === 'no_show') d.no_show++;
    if (steps.includes('sat')) d.sat++;
    if (steps.includes('prezis')) d.prezis++;
    if (steps.includes('sales')) d.sales++;
  }

  return {
    filter: f,
    activity: { ...a, attempts_per_lead: ratio(a.attempts, a.leads_called), dials_per_contact: ratio(a.dials, a.contacts), untimed_calls: g.untimedInRange },
    by_caller: g.callerGroups.map((c) => {
      const m = callMetrics(c.calls, CALLER_MATCH);
      return {
        key: c.key, ...m, called_back: c.leads.length, called_back_rate: ratio(c.leads.length, m.leads_called),
        contact_rate: ratio(m.contacts, m.attempts), appt_rate: ratio(m.appointments, m.attempts), appts_per_contact: ratio(m.appointments, m.contacts),
      };
    }),
    by_type: byType,
    all_types: { ...typeRow('', calls, appts), label: 'All lead types', never_called: [...never.values()].reduce((n, x) => n + x, 0), booked_target: null },
    targets,
    best_time: bestTimeReport(g.bestGroups, g.untimedInRange, f.tz, loadCallingSettings(db).best_time.min_calls),
    appointments: {
      ...appointmentCounts(appts),
      by_type: [...apptsByType].sort(([x], [y]) => x.localeCompare(y)).map(([k, rows]) => ({ key: k, label: typeLabel(k), ...appointmentCounts(rows) })),
      by_lead_time: LEAD_TIMES.filter((t) => byLeadTime.has(t.key)).map((t) => ({ key: t.key, label: t.label, ...appointmentCounts(byLeadTime.get(t.key)!) })),
    },
    days: [...days.values()].sort((x, y) => x.day.localeCompare(y.day)),
  };
}

// ---------- drill-down ----------

export const DrillSpec = z.object({
  section: z.enum(['activity', 'by_hour', 'best_time', 'by_county', 'by_caller', 'by_batch', 'benchmarks']),
  key: z.string().max(200).default('all'),
  metric: z.string().max(40),
});
export type DrillSpec = z.infer<typeof DrillSpec>;

/** The calls or leads behind one number in the report. */
export function drill(db: DB, f: ReportFilter, spec: DrillSpec) {
  const g = buildGroups(db, f);
  const pick: Record<DrillSpec['section'], Group[]> = {
    activity: [g.activity],
    by_hour: g.hourGroups,
    best_time: g.bestGroups,
    by_county: g.countyGroups,
    by_caller: g.callerGroups,
    by_batch: g.batchGroups,
    benchmarks: g.typeGroups,
  };
  const group = spec.section === 'by_batch' && spec.key.startsWith('bulk:')
    ? bulkGroup(db, g.batchGroups, spec.key)
    : pick[spec.section].find((x) => x.key === spec.key) ?? { key: spec.key, calls: [], leads: [] };
  if (spec.metric in CALL_METRICS) {
    const m = CALL_METRICS[spec.metric as CallMetric];
    const calls = group.calls.filter(m.pred);
    if (spec.metric === 'leads_called') {
      const ids = new Set(calls.map((c) => c.lead_id));
      return { kind: 'leads' as const, rows: leadRowsById(db, [...ids]) };
    }
    return { kind: 'calls' as const, rows: calls.map(callOut) };
  }
  if (spec.metric in LEAD_METRICS) {
    const m = LEAD_METRICS[spec.metric as LeadMetric];
    return { kind: 'leads' as const, rows: group.leads.filter(m.pred).map(leadOut) };
  }
  throw new DomainError(`unknown number "${spec.metric}"`);
}

/** Every batch of one bulk import as one group, for "By batch" when its files are shown together. */
function bulkGroup(db: DB, batches: Group[], key: string): Group {
  const bulkOf = bulkOfBatch(db);
  const mine = batches.filter((b) => bulkOf.get(b.key) === key.slice(5));
  return { key, calls: mine.flatMap((b) => b.calls), leads: mine.flatMap((b) => b.leads) };
}

function callOut(c: CallRow) {
  return {
    id: c.id, lead_id: c.lead_id, requested_at: c.requested_at, time_known: c.time_known, lead_name: c.lead_name,
    county: c.county, state: c.state, to_e164: c.to_e164, from_label: c.from_label, outcome_code: c.outcome_code,
    outcome: c.outcome_label, do_not_call: c.do_not_call, dials: c.dial_count, talk_seconds: c.talk_seconds, channel: c.channel,
  };
}
function leadOut(l: LeadRow) {
  return {
    lead_id: l.lead_id, lead_name: l.lead_name, phone_e164: l.phone_e164, county: l.county, state: l.state,
    batch_name: l.batch_name, lead_type: l.lead_type, price_cents: l.price_cents, status: l.status, attempts_total: l.attempts_total,
  };
}
function leadRowsById(db: DB, ids: string[]) {
  if (!ids.length) return [];
  return (
    db
      .prepare(
        `SELECT l.id lead_id, ${LEAD_NAME} lead_name, l.phone_e164,
                l.county, l.state, b.name batch_name, l.lead_type, l.price_cents, s.status, coalesce(s.attempts_total, 0) attempts_total
         FROM lead l JOIN import_batch b ON b.id = l.batch_id LEFT JOIN lead_state s ON s.lead_id = l.id
         WHERE l.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as ReturnType<typeof leadOut>[]
  );
}

// ---------- per-call export ----------

/**
 * Every call in the date range, one row each, for spreadsheets, other systems or analysis.
 * Includes calls imported from a spreadsheet's Status column (time_known = no), which Activity leaves out.
 * Health fields are never included.
 */
export function reportCalls(db: DB, f: ReportFilter) {
  const countyCodes = loadCountyCodes(db);
  return loadCalls(db, f, true).map((c) => {
    const t = localParts(c.requested_at, f.tz, f.tz);
    return {
      call_id: c.id,
      date: t.date,
      time: c.time_known ? t.time : '',
      time_known: c.time_known ? 'yes' : 'no',
      called_at_utc: c.requested_at,
      lead_id: c.lead_id,
      lead_name: c.lead_name,
      lead_phone: c.to_e164,
      county: c.county ?? '',
      state: c.state ?? '',
      lead_type: c.lead_type ?? '',
      batch: c.batch_name,
      caller_id: c.from_e164 ?? '',
      caller_id_label: c.from_label ?? '',
      caller_id_match: callerMatch(c, countyCodes),
      outcome_code: c.outcome_code ?? '',
      outcome: c.outcome_label ?? '',
      contact: c.contact ? 'yes' : 'no',
      do_not_call: c.do_not_call ? 'yes' : 'no',
      left_voicemail: c.left_voicemail ? 'yes' : 'no',
      dials: c.dial_count,
      talk_seconds: c.talk_seconds ?? '',
      // Logged live on the Calling page: when you pressed Dial (if you did) and when you saved.
      dialed_at_utc: c.ended_at && c.started_at !== c.requested_at ? c.started_at : '',
      saved_at_utc: c.ended_at ?? '',
      channel: c.channel,
    };
  });
}

/** The report and its calls in one JSON document, with what each number means, for another system or an AI to read. */
export function reportJson(db: DB, f: ReportFilter) {
  return {
    exported_at: new Date().toISOString(),
    notes: {
      date_range: `Calls from ${f.from} up to (not including) ${f.to}. Local dates and times are in ${f.tz}.`,
      activity: 'Activity and by_hour leave out calls imported from a spreadsheet (time_known = no); by_county and calls include them.',
      all_time: 'best_time, by_batch and benchmarks are all-time for the leads in the county / area-code filter, not just this date range.',
      best_time: 'best_time is in the lead\'s local time (weekday 0 = Sunday): contact_rate is contacts / attempts over every timed first call, per weekday and hour (cells), per weekday (by_weekday), per hour (by_hour) and overall; days is how many dates those calls fall on. Spreadsheet calls with no real time are left out (untimed_calls).',
      dials_vs_attempts: 'An attempt is one logged call to a lead; one attempt can be several dials (redials of the same number).',
      contact: 'A contact is a call whose outcome counts as talking to a person. Conversations are calls with 2 minutes or more of talk time.',
      do_not_call: 'do_not_call: the person asked not to be called again. It sits beside the outcome, and the lead goes to the dead pile.',
      sat_sold: 'In by_batch and benchmarks, sat and sold count leads whose appointment sat (sat no sale, prezi or sale) or sold, from Unitrust or the Appointment side, all time. close_rate is sold / sat; cost_per_sale is cost / sold.',
      profit: 'profit: lead_spend is the price of leads in batches imported in the dates; commission is the advance on policies paid in the dates (AP x (comp level - comp hit) % x advance %), pending the same for policies applied for in the dates and not paid yet. commission, pending and net in by_batch and benchmarks are all time. Chargebacks and the part of the AP after the advance are not counted.',
      rates: 'Rates are fractions from 0 to 1 (null when there is nothing to divide by). Money is in cents.',
      caller_id_match: 'local: the caller ID area code is one set for the lead\'s county (or the lead\'s own area code); out_of_area: it is not; unknown: no caller ID recorded.',
    },
    summary: buildReport(db, f),
    calls: reportCalls(db, f),
  };
}

// ---------- Excel ----------

const CALLER_LABELS: Record<CallerMatch, string> = { local: 'Local number', out_of_area: 'Out-of-area number', unknown: 'No caller ID recorded' };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pct = (x: number | null) => (x == null ? '' : Math.round(x * 1000) / 10);
const money = (c: number | null) => (c == null ? '' : Math.round(c) / 100);
const hourLabel = (h: number) => `${((h + 11) % 12) + 1} ${h < 12 ? 'AM' : 'PM'}`;

/** The report as sheets for Excel, with every call in the range on the last sheet. */
export function reportSheets(r: ReturnType<typeof buildReport>, calls: ReturnType<typeof reportCalls>) {
  const a = r.activity;
  return [
    {
      name: 'Activity',
      rows: [
        { item: 'From', value: r.filter.from }, { item: 'To', value: r.filter.to },
        { item: 'Dials', value: a.dials }, { item: 'Attempts', value: a.attempts }, { item: 'Leads called', value: a.leads_called },
        { item: 'Contacts', value: a.contacts }, { item: 'Conversations (2+ min)', value: a.conversations },
        { item: 'Talk minutes', value: a.talk_minutes }, { item: 'Appointments', value: a.appointments },
        { item: 'Callbacks', value: a.callbacks }, { item: 'Bad numbers', value: a.bad_numbers },
        { item: 'Attempts per lead', value: a.attempts_per_lead == null ? '' : Math.round(a.attempts_per_lead * 100) / 100 },
        { item: 'Dials per contact', value: a.dials_per_contact == null ? '' : Math.round(a.dials_per_contact * 100) / 100 },
      ],
    },
    { name: 'By hour', rows: r.by_hour.map((h) => ({ hour: hourLabel(h.hour), dials: h.dials, attempts: h.attempts, contacts: h.contacts, appointments: h.appointments })) },
    {
      name: 'Best time to call',
      rows: [
        ...r.best_time.cells.map((b) => ({ day: WEEKDAYS[b.weekday], their_hour: hourLabel(b.hour), attempts: b.attempts, contacts: b.contacts, contact_rate_pct: pct(b.contact_rate), days: b.days })),
        ...r.best_time.by_weekday.map((b) => ({ day: WEEKDAYS[b.weekday], their_hour: 'All hours', attempts: b.attempts, contacts: b.contacts, contact_rate_pct: pct(b.contact_rate), days: b.days })),
        ...r.best_time.by_hour.map((b) => ({ day: 'All days', their_hour: hourLabel(b.hour), attempts: b.attempts, contacts: b.contacts, contact_rate_pct: pct(b.contact_rate), days: b.days })),
        { day: 'All days', their_hour: 'All hours', attempts: r.best_time.overall.attempts, contacts: r.best_time.overall.contacts, contact_rate_pct: pct(r.best_time.overall.contact_rate), days: r.best_time.overall.days },
      ],
    },
    {
      name: 'By lead age',
      rows: r.by_age.map((a) => ({ lead_age_when_called: a.label, attempts: a.attempts, contacts: a.contacts, contact_rate_pct: pct(a.contact_rate), appointments: a.appointments, appts_per_contact_pct: pct(a.booked_per_pickup) })),
    },
    {
      name: 'By county',
      rows: r.by_county.map((c) => ({ county: c.name, state: c.state, area_codes: c.area_codes, leads: c.leads, dials: c.dials, attempts: c.attempts, contacts: c.contacts, appointments: c.appointments })),
    },
    {
      name: 'Local vs out-of-area',
      rows: r.by_caller.map((c) => ({
        caller_id: CALLER_LABELS[c.key as CallerMatch], dials: c.dials, attempts: c.attempts, leads_called: c.leads_called, contacts: c.contacts,
        appointments: c.appointments, callbacks: c.callbacks, called_you_back: c.called_back,
        contact_rate_pct: pct(c.contact_rate), appt_rate_pct: pct(c.appt_rate),
        appts_per_contact_pct: pct(c.appts_per_contact),
      })),
    },
    {
      name: 'By batch',
      rows: r.by_batch.map((b) => ({
        batch: b.name, imported: b.imported_at, lead_types: b.lead_types, leads: b.leads, cost: money(b.cost), never_called: b.never_called,
        dials: b.dials, reached: b.reached, booked: b.booked, sat: b.sat, sold: b.sold, close_rate_pct: pct(b.close_rate),
        cost_per_reached: money(b.cost_per_reached), cost_per_booked: money(b.cost_per_booked), cost_per_sale: money(b.cost_per_sale),
        commission: money(b.commission), pending: money(b.pending), net: money(b.net),
      })),
    },
    {
      name: 'By lead type',
      rows: r.benchmarks.map((b) => ({
        lead_type: b.label, leads: b.leads, cost: money(b.cost), never_called: b.never_called, dials: b.dials,
        dials_per_lead: b.dials_per_lead == null ? '' : Math.round(b.dials_per_lead * 10) / 10,
        contacts: b.contacts, appointments: b.appointments, bad_numbers: b.bad_numbers, called_you_back: b.called_back,
        reached: b.reached, booked: b.booked, reached_pct: pct(b.reached_rate), booked_pct: pct(b.booked_rate),
        booked_per_reached_pct: pct(b.booked_per_reached), target_pct: pct(b.booked_target),
        sat: b.sat, sold: b.sold, close_rate_pct: pct(b.close_rate),
        cost_per_reached: money(b.cost_per_reached), cost_per_booked: money(b.cost_per_booked), cost_per_sale: money(b.cost_per_sale),
        commission: money(b.commission), pending: money(b.pending), net: money(b.net),
      })),
    },
    ...(r.profit
      ? [{
        name: 'Policies',
        rows: r.profit.rows.map((p) => ({
          client: p.client_name ?? '', lead: p.lead_name ?? '', carrier: p.carrier, product: p.product, status: p.status ?? '',
          counts_as: p.stage, applied: p.applied_on ?? '', paid: p.paid_on ?? '', ap: money(p.ap_cents), comp_level: p.level ?? '',
          comp_hit: p.comp_hit_points ?? '', advance_pct: p.advance_pct ?? '', commission: money(p.commission_cents),
        })),
      }]
      : []),
    ...(r.objections
      ? [{
        name: 'Objections',
        rows: r.objections.rows.map((o) => ({
          objection: o.label, all: o.n,
          ...Object.fromEntries(r.objections!.types.map((t) => [t.label, o.by_type[t.key] ?? 0])),
        })),
      }]
      : []),
    ...(r.texts
      ? [{ name: 'Texts', rows: r.texts.rows.map((t) => ({ text: t.name, sent: t.texts, leads: t.leads, booked_after: t.booked })) }]
      : []),
    { name: 'Calls', rows: calls },
  ];
}

/** The first calls (not appointment calls) the top bar counts, from @from to @to, for leads matching `leadSql`. */
function firstCalls(leadSql: string) {
  return `SELECT c.id, c.lead_id, c.requested_at, c.dial_count, oc.counts_as_human_contact h, o.outcome_code
         FROM call c LEFT JOIN call_outcome o ON o.call_id = c.id
           AND ${CURRENT_OUTCOME}
         LEFT JOIN outcome_code oc ON oc.code = o.outcome_code
         WHERE c.requested_at >= @from AND c.requested_at < @to AND c.initiation_result = 'accepted' AND c.voided_at IS NULL
           -- First calls only: appointment calls are counted below as sat, prezis and sales.
           AND coalesce(oc.kind, 'first_call') = 'first_call'
           -- Calls from a spreadsheet's history have a date but no real time, so they aren't today's work (same as Reports).
           AND c.time_known <> 0
           AND c.lead_id IN (SELECT l.id FROM lead l WHERE ${leadSql})`;
}

/**
 * The goal streak: each day from `fromDay` to `toDay` (days where you are, `tz`) with the top bar's dials, pickups,
 * appointments set and presentations, plus your goals and days off. Same counting as `todayStats`, day by day.
 */
export function goalDays(db: DB, fromDay: string, toDay: string, tz: string) {
  const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const days = new Map<string, GoalDay>();
  for (let t = Date.parse(`${fromDay}T12:00:00Z`); ; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (day > toDay) break;
    days.set(day, { day, dials: 0, pickups: 0, appts: 0, prezis: 0 });
  }
  // A day either side, so every local day is covered whatever the time zone.
  const from = new Date(Date.parse(`${fromDay}T00:00:00Z`) - 86_400_000).toISOString();
  const to = new Date(Date.parse(`${toDay}T00:00:00Z`) + 2 * 86_400_000).toISOString();
  const rows = db.prepare(firstCalls('1')).all({ from, to }) as { id: string; requested_at: string; dial_count: number | null; h: number | null; outcome_code: string | null }[];
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const d = days.get(dayOf.format(new Date(r.requested_at)));
    if (!d) continue;
    d.dials += r.dial_count ?? 0;
    if (r.h === 1) d.pickups++;
    if (outcomeDef(r.outcome_code)?.apptSet) d.appts++;
  }
  for (const a of appointmentsOnDays(db, fromDay, toDay)) {
    const d = days.get(a.day);
    if (d && a.outcome !== 'pending' && APPT_RESULTS[a.outcome].funnel.includes('prezis')) d.prezis++;
  }
  const s = loadCallingSettings(db);
  const first = db.prepare('SELECT min(requested_at) at FROM call WHERE voided_at IS NULL AND time_known <> 0').get() as { at: string | null };
  return { goals: s.goals, tiers: s.tiers, days_off: s.days_off, since: first.at ? dayOf.format(new Date(first.at)) : null, days: [...days.values()] };
}

/**
 * The top bar's numbers for today (or any range), with the daily goals. With `day` (YYYY-MM-DD), also how that day's
 * Unitrust appointments went, once the extension has sent any.
 */
/**
 * Your numbers for a time range (the top bar and the funnel). Dials, leads called, pickups and appointments set
 * count first calls made from `from` to `to`. `day` adds that day's appointments (top bar); `days` adds sat, prezis
 * and sales for appointments on those days (funnel), whether you logged them here or in Unitrust, and how many
 * appointments were for those days (on_the_day).
 */
export function todayStats(db: DB, from: string, to: string, day?: string, days?: { from: string; to: string }, group: GroupFilter = {}) {
  const g = groupWhere('l.county_key', group);
  const row = db
    .prepare(
      `WITH cur AS (${firstCalls(g.sql)})
       SELECT COUNT(DISTINCT id) attempts, COUNT(DISTINCT lead_id) unique_leads,
              (SELECT coalesce(SUM(dial_count), 0) FROM call WHERE id IN (SELECT id FROM cur)) dials,
              COUNT(DISTINCT CASE WHEN h = 1 THEN id END) human_contacts,
              COUNT(DISTINCT CASE WHEN outcome_code IN ${sqlCodes((o) => o.apptSet)} THEN id END) appointments,
              COUNT(DISTINCT CASE WHEN outcome_code IN ${sqlCodes((o) => o.callback)} THEN id END) callbacks
       FROM cur`,
    )
    .get({ from, to, ...g.params }) as { attempts: number; unique_leads: number; dials: number; human_contacts: number; appointments: number; callbacks: number };
  const appts = day && hasAppointments(db) ? appointmentCounts(appointmentsOnDays(db, day, day, g)) : null;
  const inRange = days ? appointmentCounts(appointmentsOnDays(db, days.from, days.to, g)) : null;
  // on_the_day: appointments for those days, whenever they were set (moved-away ones left out), for the funnel's
  // "only appointments on these days" tick.
  const funnel = inRange
    ? { on_the_day: inRange.appointments - inRange.rescheduled, sat: inRange.sat, prezis: inRange.prezis, sales: inRange.sold }
    : null;
  const steps = loadFunnelSteps(db);
  const cs = loadCallingSettings(db);
  return { ...row, goals: cs.goals, tiers: cs.tiers, appts, funnel, steps, formula_counts: funnelFormulaCounts(db, from, to, steps, g) };
}

/** What a number in the top bar counts, for the list of leads behind it. */
export const TODAY_MEASURES = ['dials', 'leads_called', 'pickups', 'appts_set', 'sat', 'prezis', 'sales', 'no_show'] as const;
export type TodayMeasure = (typeof TODAY_MEASURES)[number];

export interface TodayLead {
  lead_id: string;
  name: string;
  lead_type: string | null;
  phone_e164: string | null;
  /** What happened: the last call's outcome today, or how the appointment went. */
  what: string | null;
  /** The last call today, or the appointment's time. */
  at: string | null;
  /** Calls to this lead today (first calls), and dials over them. */
  calls: number;
  dials: number;
}

/**
 * The leads behind one number in the top bar, by the same rules as `todayStats`: first calls from `from` to `to` for
 * dials, leads called, pickups and appointments set; appointments on `day` for sat, presentations, sales and no-shows.
 * Latest first.
 */
export function todayLeads(db: DB, from: string, to: string, day: string, measure: TodayMeasure): TodayLead[] {
  if (measure === 'sat' || measure === 'prezis' || measure === 'sales' || measure === 'no_show') {
    const step = measure === 'sales' ? 'sales' : measure;
    const rows = appointmentsOnDays(db, day, day).filter((a) =>
      step === 'no_show' ? a.outcome === 'no_show' : a.outcome !== 'pending' && (APPT_RESULTS[a.outcome].funnel as readonly string[]).includes(step));
    const phones = new Map((db.prepare('SELECT id, phone_e164 FROM lead WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(rows.map((r) => r.lead_id))) as { id: string; phone_e164: string | null }[]).map((r) => [r.id, r.phone_e164]));
    return rows.map((a) => ({
      lead_id: a.lead_id, name: a.lead_name, lead_type: a.lead_type, phone_e164: phones.get(a.lead_id) ?? null,
      what: a.outcome === 'pending' ? null : APPT_RESULTS[a.outcome].label, at: a.time ? `${a.day}T${a.time}` : a.day, calls: 0, dials: 0,
    }));
  }
  const want = measure === 'pickups' ? 'h = 1' : measure === 'appts_set' ? `outcome_code IN ${sqlCodes((x) => x.apptSet)}` : '1';
  return db
    .prepare(
      `WITH cur AS (
         SELECT c.id, c.lead_id, c.requested_at, c.dial_count, o.outcome_code, oc.label, coalesce(oc.counts_as_human_contact, 0) h
         FROM call c LEFT JOIN call_outcome o ON o.call_id = c.id AND ${CURRENT_OUTCOME}
         LEFT JOIN outcome_code oc ON oc.code = o.outcome_code
         WHERE c.requested_at >= @from AND c.requested_at < @to AND c.initiation_result = 'accepted' AND c.voided_at IS NULL
           AND coalesce(oc.kind, 'first_call') = 'first_call' AND c.time_known <> 0)
       SELECT l.id lead_id, ${LEAD_NAME} name, l.lead_type, l.phone_e164,
              (SELECT label FROM cur c2 WHERE c2.lead_id = l.id ORDER BY c2.requested_at DESC LIMIT 1) what,
              (SELECT max(requested_at) FROM cur c2 WHERE c2.lead_id = l.id) at,
              (SELECT COUNT(*) FROM cur c2 WHERE c2.lead_id = l.id) calls,
              (SELECT coalesce(SUM(dial_count), 0) FROM cur c2 WHERE c2.lead_id = l.id) dials
       FROM lead l
       WHERE l.id IN (SELECT lead_id FROM cur WHERE ${want})
       ORDER BY at DESC`,
    )
    .all({ from, to }) as TodayLead[];
}
