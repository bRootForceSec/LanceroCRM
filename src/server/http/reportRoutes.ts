import type { FastifyInstance } from 'fastify';
import * as z from 'zod/v4';
import type { DB } from '../db/connection.js';
import { DomainError } from '../core/errors.js';
import { parseList } from '../domain/groupFilter.js';
import { analytics, buildReport, drill, DrillSpec, loadTargets, reportCalls, reportJson, reportSheets, saveTargets, type ReportFilter, TODAY_MEASURES, todayLeads, todayStats, goalDays } from '../domain/reports.js';
import { toCsv, toXlsx } from '../domain/exporter.js';
import { unmarkedAppointments } from '../domain/unitrustAppointments.js';
import { loadFunnelSteps, saveFunnelSteps } from '../domain/funnel.js';
import { isApptDays, type ApptDays } from '../../shared/leadFilter.js';

/** An IANA time zone this computer knows. */
const validTimeZone = (tz: string) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };

const filterQuery = z.object({
  from: z.string().max(40),
  to: z.string().max(40),
  tz: z.string().max(80).default('UTC'),
  counties: z.string().max(4000).optional(),
  area_codes: z.string().max(400).optional(),
  /** A lead type code, or "none" for leads with no type. */
  lead_type: z.string().max(40).optional(),
});

function toFilter(q: z.infer<typeof filterQuery>): ReportFilter {
  if (Number.isNaN(Date.parse(q.from)) || Number.isNaN(Date.parse(q.to))) throw new DomainError('pick a valid date range');
  let tz = q.tz;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    tz = 'UTC';
  }
  const leadType = !q.lead_type ? undefined : q.lead_type === 'none' ? '' : q.lead_type;
  return { from: q.from, to: q.to, tz, counties: parseList(q.counties), areaCodes: parseList(q.area_codes), leadType };
}

export function registerReportRoutes(app: FastifyInstance, deps: { db: DB }) {
  const { db } = deps;

  // ---------- reports ----------
  app.get('/api/reports', async (req) => buildReport(db, toFilter(filterQuery.parse(req.query))));

  // The Analytics page.
  app.get('/api/analytics', async (req) => analytics(db, toFilter(filterQuery.parse(req.query))));

  app.get('/api/reports/drill', async (req) => {
    const q = filterQuery.extend(DrillSpec.shape).parse(req.query);
    return drill(db, toFilter(q), { section: q.section, key: q.key, metric: q.metric });
  });

  app.get('/api/reports/export.xlsx', async (req, reply) => {
    const f = toFilter(filterQuery.parse(req.query));
    const buf = await toXlsx(reportSheets(buildReport(db, f), reportCalls(db, f)));
    return reply
      .header('content-disposition', `attachment; filename="report-${f.from.slice(0, 10)}.xlsx"`)
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .send(buf);
  });

  // Every call in the range, one row each, for another system or a spreadsheet.
  app.get('/api/reports/calls.csv', async (req, reply) => {
    const f = toFilter(filterQuery.parse(req.query));
    return reply
      .header('content-disposition', `attachment; filename="report-calls-${f.from.slice(0, 10)}.csv"`)
      .type('text/csv')
      .send(toCsv(reportCalls(db, f)));
  });

  // The whole report plus its calls, for another system or for analysis.
  app.get('/api/reports/export.json', async (req, reply) => {
    const f = toFilter(filterQuery.parse(req.query));
    return reply
      .header('content-disposition', `attachment; filename="report-${f.from.slice(0, 10)}.json"`)
      .type('application/json')
      .send(JSON.stringify(reportJson(db, f), null, 2));
  });

  app.get('/api/reports/targets', async () => loadTargets(db));
  app.put('/api/reports/targets', async (req) => {
    try {
      return saveTargets(db, req.body);
    } catch (e: any) {
      if (e instanceof z.ZodError) throw new DomainError('targets must be between 0% and 100%');
      throw e;
    }
  });

  app.get('/api/funnel/steps', async () => loadFunnelSteps(db));
  app.put('/api/funnel/steps', async (req) => saveFunnelSteps(db, req.body));

  app.get('/api/stats/today', async (req) => {
    const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    const q = z.object({ from: z.string().max(40), to: z.string().max(40), day: ymd.optional(), from_day: ymd.optional(), to_day: ymd.optional() }).parse(req.query);
    return todayStats(db, q.from, q.to, q.day, q.from_day && q.to_day ? { from: q.from_day, to: q.to_day } : undefined);
  });

  // The goal streak: each day's numbers against your goals (Analytics → Streak, and the top bar's streak).
  app.get('/api/stats/streak', async (req) => {
    const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
    const q = z.object({ from_day: ymd, to_day: ymd, tz: z.string().max(64).refine(validTimeZone, 'unknown time zone') }).parse(req.query);
    if (q.to_day < q.from_day || Date.parse(q.to_day) - Date.parse(q.from_day) > 400 * 86_400_000) throw new DomainError('pick up to 400 days');
    return goalDays(db, q.from_day, q.to_day, q.tz);
  });

  // The leads behind one number in the top bar (click it).
  app.get('/api/stats/today/leads', async (req) => {
    const q = z.object({ from: z.string().max(40), to: z.string().max(40), day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), measure: z.enum(TODAY_MEASURES) }).parse(req.query);
    return todayLeads(db, q.from, q.to, q.day, q.measure);
  });

  // Appointments on those days still blue in Unitrust, for the reminder beside the no-shows.
  app.get('/api/appointments/unmarked', async (req) => {
    const q = z.object({ days: z.string().refine(isApptDays, 'unknown appointment day') }).parse(req.query);
    return unmarkedAppointments(db, q.days as ApptDays);
  });
}
