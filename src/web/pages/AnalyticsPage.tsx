import { useEffect, useMemo, useState } from 'react';
import { api, fmtDateTime, fmtMoney, fmtPhone } from '../api';
import { useApp } from '../App';
import { GroupPicker, useGroups } from '../components/GroupPicker';
import { LeadViewer, type ViewerItem } from '../components/LeadViewer';
import { getStored, getStoredJson, setStored, setStoredJson } from '../storage';
import { addDays, startOfDay, ymd } from '../when';
import { useLeadTypes } from '../leadTypes';
import { StreakView } from '../components/Streak';

// Analytics: one date range, lead type and county filter at the top, and a few views of the same numbers in tabs:
// Overview (activity and local vs out-of-area caller ID), Lead types (conversion), Best time (the heatmap),
// Appointments (show and close rate) and Trend (your numbers over time, as you pick them). Most numbers open the calls
// or leads behind them.

type Section = 'activity' | 'best_time' | 'by_caller';
interface Drill { section: Section; key: string; metric: string; title: string }
type A = any;

const RANGES = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['week', 'This week'],
  ['month', 'This month'],
  ['30d', 'Last 30 days'],
  ['all', 'All time'],
  ['custom', 'Pick dates'],
] as const;
type RangeKey = (typeof RANGES)[number][0];
const isRange = (k: string | null): k is RangeKey => RANGES.some(([x]) => x === k);

const TABS = [
  ['overview', 'Overview'],
  ['types', 'Lead types'],
  ['best_time', 'Best time'],
  ['appointments', 'Appointments'],
  ['trend', 'Trend'],
  ['streak', 'Streak'],
] as const;
type TabKey = (typeof TABS)[number][0];
const isTab = (k: string | null): k is TabKey => TABS.some(([x]) => x === k);

/** Before any call this CRM could hold: "All time" starts here. */
const ALL_TIME_FROM = new Date(2000, 0, 1);

function rangeFor(k: RangeKey, custom: { from: string; to: string }): { from: Date; to: Date } {
  const today = startOfDay(new Date());
  switch (k) {
    case 'today': return { from: today, to: addDays(today, 1) };
    case 'yesterday': return { from: addDays(today, -1), to: today };
    case 'week': return { from: addDays(today, -today.getDay()), to: addDays(today, 1) };
    case 'month': return { from: new Date(today.getFullYear(), today.getMonth(), 1), to: addDays(today, 1) };
    case '30d': return { from: addDays(today, -29), to: addDays(today, 1) };
    case 'all': return { from: ALL_TIME_FROM, to: addDays(today, 1) };
    case 'custom': {
      const f = custom.from ? new Date(`${custom.from}T00:00:00`) : today;
      const t = custom.to ? addDays(new Date(`${custom.to}T00:00:00`), 1) : addDays(today, 1);
      return { from: f, to: t > f ? t : addDays(f, 1) };
    }
  }
}

const pct = (x: number | null | undefined) => (x == null ? '–' : `${Math.round(x * 100)}%`);
const num = (x: number | null | undefined, digits = 1) => (x == null ? '–' : x.toFixed(digits));
const CALLER_LABELS: Record<string, string> = { local: 'Local number', out_of_area: 'Out-of-area number', unknown: 'No caller ID recorded' };
const hourLabel = (h: number) => `${((h + 11) % 12) + 1}${h < 12 ? 'a' : 'p'}`;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY_NAMES = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];

export function AnalyticsPage() {
  const { toast } = useApp();
  const { types } = useLeadTypes();
  const [range, setRange] = useState<RangeKey>(() => { const r = getStored('mpcrm.analytics.range'); return isRange(r) ? r : 'week'; });
  const [tab, setTab] = useState<TabKey>(() => { const t = getStored('mpcrm.analytics.tab'); return isTab(t) ? t : 'overview'; });
  const [custom, setCustom] = useState({ from: ymd(new Date()), to: ymd(new Date()) });
  /** A lead type code, "none" for leads with no type, or '' for every type. */
  const [leadType, setLeadType] = useState('');
  const [groups, setGroups, groupParams] = useGroups();
  const [r, setR] = useState<A | null>(null);
  const [drill, setDrill] = useState<Drill | null>(null);
  const [open, setOpen] = useState<{ id: string; list: ViewerItem[] } | null>(null);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { from, to } = rangeFor(range, custom);
  const params = useMemo(
    () => ({ from: from.toISOString(), to: to.toISOString(), tz, ...(leadType ? { lead_type: leadType } : {}), ...groupParams }),
    [from.getTime(), to.getTime(), tz, leadType, groupParams.counties, groupParams.area_codes], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const load = () => api.get<A>('/analytics', params).then(setR).catch((e) => toast(e.message, 'error'));
  useEffect(() => void load(), [params]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setStored('mpcrm.analytics.range', range), [range]);
  useEffect(() => setStored('mpcrm.analytics.tab', tab), [tab]);
  // The top bar's streak opens this tab, even when Analytics is already open.
  useEffect(() => {
    const on = (e: Event) => { const t = (e as CustomEvent<string>).detail; if (isTab(t)) setTab(t); };
    window.addEventListener('mpcrm:analytics-tab', on);
    return () => window.removeEventListener('mpcrm:analytics-tab', on);
  }, []);

  /** A number you can click to see the rows behind it. */
  const N = ({ section, k = 'all', metric, title, children }: { section: Section; k?: string; metric: string; title: string; children: React.ReactNode }) => (
    <button className="num" onClick={() => setDrill({ section, key: k, metric, title })} title="Show what's behind this number">{children}</button>
  );
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]).toString();
  const dates = range === 'all' ? 'All time' : `${from.toLocaleDateString()}${to.getTime() - from.getTime() > 86_400_000 ? ` – ${addDays(to, -1).toLocaleDateString()}` : ''}`;

  return (
    <>
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2>Analytics <span className="muted small">{dates}</span></h2>
          <div className="row" role="group" aria-label="Export these numbers">
            <span className="muted">Export</span>
            <a className="btn small" href={`/api/reports/export.xlsx?${q}`} title="Every number for these dates, plus a sheet with each call">Excel</a>
            <a className="btn small" href={`/api/reports/calls.csv?${q}`} title="One row per call in these dates">Calls (CSV)</a>
          </div>
        </div>
        <div className="row">
          <div className="tabs" role="group" aria-label="Dates">
            {RANGES.map(([k, label]) => (
              <button key={k} className={range === k ? 'active' : ''} aria-pressed={range === k} onClick={() => setRange(k)}>{label}</button>
            ))}
          </div>
          {range === 'custom' && (
            <>
              <label className="field"><span>From</span><input type="date" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} /></label>
              <label className="field"><span>To</span><input type="date" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} /></label>
            </>
          )}
          <select value={leadType} onChange={(e) => setLeadType(e.target.value)} aria-label="Lead type" style={{ width: 'auto', maxWidth: '16rem' }}>
            <option value="">All lead types</option>
            {types.map((t) => <option key={t.code} value={t.code}>{t.label}</option>)}
            <option value="none">No lead type</option>
          </select>
          <GroupPicker groups={groups} onChange={setGroups} />
        </div>
      </div>

      <nav className="analytics-tabs" role="tablist" aria-label="Views">
        {TABS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>{label}</button>
        ))}
      </nav>

      {tab === 'streak' ? <StreakView /> : !r ? <div className="empty">Loading…</div> : (
        <>
          {tab === 'overview' && <><Activity a={r.activity} N={N} /><ByCaller rows={r.by_caller} N={N} /></>}
          {tab === 'types' && <ByType r={r} onSaved={load} />}
          {tab === 'best_time' && <BestTime b={r.best_time} onPick={(key, metric, label) => setDrill({ section: 'best_time', key, metric, title: `${metric === 'contacts' ? 'Pickups' : metric === 'appointments' ? 'Appointments set' : 'Calls'} ${label}` })} />}
          {tab === 'appointments' && <Appointments a={r.appointments} />}
          {tab === 'trend' && <Trend days={r.days} from={range === 'all' ? null : ymd(from)} to={ymd(addDays(to, -1))} />}
        </>
      )}

      {drill && <DrillModal params={params} drill={drill} onClose={() => setDrill(null)} onOpen={(id, list) => setOpen({ id, list })} />}
      {open && <LeadViewer id={open.id} list={open.list} onClose={() => setOpen(null)} />}
    </>
  );
}

type NProps = { section: Section; k?: string; metric: string; title: string; children: React.ReactNode };

function Activity({ a, N }: { a: A; N: (p: NProps) => React.ReactNode }) {
  return (
    <div className="card">
      <h3>Activity</h3>
      <div className="summary-tiles">
        <div><b><N section="activity" metric="dials" title="Dials">{a.dials}</N></b>Dials</div>
        <div><b><N section="activity" metric="attempts" title="Attempts">{a.attempts}</N></b>Attempts</div>
        <div><b><N section="activity" metric="leads_called" title="Leads called">{a.leads_called}</N></b>Leads called</div>
        <div><b><N section="activity" metric="contacts" title="Pickups">{a.contacts}</N></b>Pickups</div>
        <div><b><N section="activity" metric="conversations" title="Conversations of 2+ minutes">{a.conversations}</N></b>Talks of 2+ min</div>
        <div><b><N section="activity" metric="talk_minutes" title="Calls with talk time">{a.talk_minutes}</N></b>Talk minutes</div>
        <div><b><N section="activity" metric="appointments" title="Appointments set">{a.appointments}</N></b>Appts set</div>
        <div><b><N section="activity" metric="callbacks" title="Callbacks">{a.callbacks}</N></b>Callbacks</div>
        <div><b><N section="activity" metric="bad_numbers" title="Bad numbers">{a.bad_numbers}</N></b>Bad numbers</div>
        <div><b>{num(a.attempts_per_lead)}</b>Attempts per lead</div>
        <div><b>{num(a.dials_per_contact)}</b>Dials per pickup</div>
      </div>
      {a.untimed_calls > 0 && <p className="help">{a.untimed_calls} call(s) imported from a spreadsheet fall in these dates. They're left out because their real time isn't known.</p>}
    </div>
  );
}

function ByCaller({ rows, N }: { rows: A[]; N: (p: NProps) => React.ReactNode }) {
  return (
    <div className="card">
      <h3>Local vs out-of-area caller ID</h3>
      {rows.length === 0 ? (
        <p className="muted">No calls in these dates.</p>
      ) : (
        <div className="scroll-x">
          <table className="grid">
            <thead>
              <tr><th>Caller ID</th><th>Dials</th><th>Attempts</th><th>Pickups</th><th>Pickup rate</th><th>Appts set</th><th>Appts per attempt</th><th>Appts per pickup</th><th>Callbacks set</th><th>Called you back</th></tr>
            </thead>
            <tbody>
              {rows.map((c) => {
                const label = CALLER_LABELS[c.key] ?? c.key;
                const cell = (metric: string, title: string) => <td><N section="by_caller" k={c.key} metric={metric} title={`${title}: ${label}`}>{c[metric]}</N></td>;
                return (
                  <tr key={c.key}>
                    <td>{label}</td>
                    {cell('dials', 'Dials')}{cell('attempts', 'Attempts')}{cell('contacts', 'Pickups')}<td><b>{pct(c.contact_rate)}</b></td>
                    {cell('appointments', 'Appointments')}<td>{pct(c.appt_rate)}</td><td>{pct(c.appts_per_contact)}</td>{cell('callbacks', 'Callbacks set')}
                    <td><N section="by_caller" k={c.key} metric="called_back" title={`Called you back: ${label}`}>{c.called_back}</N> <span className="muted">({pct(c.called_back_rate)} of leads called)</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="help">
        Local means the number you called from has one of the area codes for the lead's county (Settings → Leads), or the lead's own area code
        for a county with none set. Called you back counts leads you ticked "Called me back" in these dates, under the number you last called them from.
      </p>
    </div>
  );
}

/** Conversion by lead type for the dates, against your booked-per-pickup targets (from the flier). */
function ByType({ r, onSaved }: { r: A; onSaved: () => void }) {
  const { toast } = useApp();
  const [edit, setEdit] = useState(false);
  const [t, setT] = useState<A>(r.targets);
  useEffect(() => setT(r.targets), [r.targets]);
  const save = async () => {
    try {
      await api.put('/reports/targets', t);
      setEdit(false);
      onSaved();
      toast('Targets saved');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const vs = (actual: number | null, target: number | null) => (actual == null || target == null ? '' : actual >= target ? 'good' : 'bad');
  const P = ({ v, on }: { v: number | null; on: (n: number | null) => void }) => (
    <input className="pct" type="number" min={0} max={100} step={0.5} value={v == null ? '' : Math.round(v * 1000) / 10} onChange={(e) => on(e.target.value === '' ? null : Number(e.target.value) / 100)} />
  );
  const line = (b: A, total = false) => (
    <tr key={b.key || 'none'} className={total ? 'total-row' : undefined}>
      <td>{b.label}</td><td>{b.leads_called}</td><td>{b.dials}</td><td>{num(b.dials_per_appt)}</td>
      <td>{b.reached} <span className="muted small">{pct(b.reached_rate)}</span></td>
      <td>{b.booked} <span className="muted small">{pct(b.booked_rate)}</span></td>
      <td className={total ? '' : vs(b.booked_per_reached, b.booked_target)}>
        <b>{pct(b.booked_per_reached)}</b>{' '}
        {!total && (edit ? (
          <span className="muted">target <P v={t.booked_per_contact[b.key] ?? null} on={(n) => setT({ ...t, booked_per_contact: Object.fromEntries(Object.entries({ ...t.booked_per_contact, [b.key]: n }).filter(([, v]) => v != null)) })} />%</span>
        ) : b.booked_target != null && <span className="muted small">target {pct(b.booked_target)}</span>)}
      </td>
      <td>{b.sat}</td><td>{pct(b.show_rate)}</td><td>{b.sold}</td><td>{pct(b.close_rate)}</td><td>{b.never_called}</td>
    </tr>
  );
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3>Conversion by lead type</h3>
        {edit ? (
          <div className="row"><button className="btn small primary" onClick={save}>Save targets</button><button className="btn small" onClick={() => { setT(r.targets); setEdit(false); }}>Cancel</button></div>
        ) : (
          <button className="btn small" onClick={() => setEdit(true)}>Edit targets</button>
        )}
      </div>
      {r.by_type.length === 0 ? <p className="muted">No calls or appointments in these dates.</p> : (
        <div className="scroll-x">
          <table className="grid">
            <thead>
              <tr>
                <th>Lead type</th><th>Leads called</th><th>Dials</th><th title="Dials it took for each appointment set">Dials per appt</th>
                <th title="Leads you reached, and the share of leads called">Reached</th><th title="Leads you booked, and the share of leads called">Booked</th>
                <th title="Of the leads you reached, the share you booked">Booked per pickup</th>
                <th title="Appointments on days in these dates where you connected with the lead">Appt picked up</th><th title="Appts picked up out of appts picked up plus no-shows">Show rate</th>
                <th>Sales</th><th title="Sales out of sat">Close rate</th><th title="Leads of this type not called yet (any date)">Never called</th>
              </tr>
            </thead>
            <tbody>
              {r.by_type.map((b: A) => line(b))}
              {r.by_type.length > 1 && line(r.all_types, true)}
            </tbody>
          </table>
        </div>
      )}
      <p className="help">
        Calls in these dates count under each lead's type now. Reached and booked count leads; the small % is out of leads called. Appt picked up, show rate,
        sales and close rate are for appointments on days in these dates. Targets start from the flier: A 4 of 5, A1 and AA 1 of 4, B 1 of 5, C 1 of 8, D 1 of 10.
      </p>
    </div>
  );
}

interface BestLine { key: string; attempts: number; contacts: number; appointments: number; contact_rate: number | null; appt_rate: number | null; days: number }
interface BestTimeData {
  overall: BestLine;
  by_weekday: (BestLine & { weekday: number })[];
  by_hour: (BestLine & { hour: number })[];
  cells: (BestLine & { weekday: number; hour: number })[];
  untimed_calls: number;
  min_calls: number;
}

/**
 * Best time to call: calls in the dates, by the lead's local weekday and hour, as the share picked up or the
 * appointments set per call. Each day and hour, with every hour and every day put together around the edge.
 */
function BestTime({ b, onPick }: { b: BestTimeData; onPick: (key: string, metric: 'contacts' | 'attempts' | 'appointments', label: string) => void }) {
  const [metric, setMetric] = useState<'pickups' | 'appts'>(() => (getStored('mpcrm.analytics.best') === 'appts' ? 'appts' : 'pickups'));
  useEffect(() => setStored('mpcrm.analytics.best', metric), [metric]);
  if (!b.overall.attempts) return <div className="card"><h3>Best time to call</h3><p className="muted">No calls in these dates. Each call you log on the Calling screen counts here.</p></div>;
  const rateOf = (x: BestLine) => (metric === 'pickups' ? x.contact_rate : x.appt_rate) ?? 0;
  const few = (x: BestLine) => x.attempts < b.min_calls;
  // One hue, light to dark, scaled to the best cell so a low rate (appointments per call) still shows its shape.
  const top = Math.max(0.0001, ...b.cells.filter((x) => !few(x)).map(rateOf), ...(b.cells.every(few) ? b.cells.map(rateOf) : []));
  const shade = (x: BestLine) => ({ '--heat': `${Math.round(Math.min(1, rateOf(x) / top) * 100)}%`, opacity: few(x) ? 0.55 : 1 }) as React.CSSProperties;
  const what = metric === 'pickups' ? 'contacts' : 'appointments';
  const rate = (x: BestLine, label: string) => (
    <button className="num" onClick={() => onPick(x.key, what, label)}
      title={`${label}: ${metric === 'pickups' ? `${x.contacts} of ${x.attempts} calls picked up` : `${x.appointments} appointments set from ${x.attempts} calls`}, over ${x.days} day(s)`}>
      {pct(rateOf(x))}
    </button>
  );
  const calls = (x: BestLine, label: string) => <button className="num small" onClick={() => onPick(x.key, 'attempts', label)} title={`Every call ${label}`}>{x.attempts}</button>;
  const hourBy = new Map(b.by_hour.map((x) => [x.hour, x]));
  const cellBy = new Map(b.cells.map((x) => [`${x.weekday}:${x.hour}`, x]));
  const lo = Math.min(8, ...b.by_hour.map((x) => x.hour));
  const hi = Math.max(20, ...b.by_hour.map((x) => x.hour));
  const hours = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3>Best time to call <span className="muted">(the lead's local time)</span></h3>
        <div className="tabs" role="group" aria-label="Show">
          <button className={metric === 'pickups' ? 'active' : ''} aria-pressed={metric === 'pickups'} onClick={() => setMetric('pickups')}>Pickup rate</button>
          <button className={metric === 'appts' ? 'active' : ''} aria-pressed={metric === 'appts'} onClick={() => setMetric('appts')}>Appts per call</button>
        </div>
      </div>
      <p>
        {metric === 'pickups'
          ? <>Picked up <b>{pct(b.overall.contact_rate)}</b> of {b.overall.attempts} calls, over {b.overall.days} day(s).</>
          : <>Set <b>{b.overall.appointments}</b> appointments from {b.overall.attempts} calls (<b>{pct(b.overall.appt_rate)}</b>), over {b.overall.days} day(s).</>}
      </p>
      <div className="scroll-x">
        <table className="heat">
          <thead><tr><th />{hours.map((h) => <th key={h}>{hourLabel(h)}</th>)}<th>All hours</th></tr></thead>
          <tbody>
            {b.by_weekday.map((d) => (
              <tr key={d.weekday}>
                <th>{WEEKDAYS[d.weekday]}</th>
                {hours.map((h) => {
                  const x = cellBy.get(`${d.weekday}:${h}`);
                  const label = `${WEEKDAYS[d.weekday]} ${hourLabel(h)}`;
                  return x ? <td key={h} className="heat-cell" style={shade(x)}>{rate(x, label)}<div>{calls(x, label)}</div></td> : <td key={h} />;
                })}
                <td className="total">
                  {d.attempts ? <>{rate(d, `on ${WEEKDAY_NAMES[d.weekday]}`)}<div>{calls(d, `on ${WEEKDAY_NAMES[d.weekday]}`)}</div></> : <span className="muted small">No calls</span>}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th>All days</th>
              {hours.map((h) => {
                const x = hourBy.get(h);
                return x ? <td key={h} className="total">{rate(x, `at ${hourLabel(h)}`)}<div>{calls(x, `at ${hourLabel(h)}`)}</div></td> : <td key={h} className="total" />;
              })}
              <td className="total">{rate(b.overall, 'at any time')}<div>{calls(b.overall, 'at any time')}</div></td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="help">
        Each box: the {metric === 'pickups' ? 'share of calls someone picked up' : 'appointments set per call'}, and (below) how many calls. The darker, the better.
        Faded boxes have fewer than {b.min_calls} calls, so they don't say much yet. Times are the lead's: a call at 9 AM your time to a lead an hour behind counts at 8 AM.
        First calls only.
      </p>
      {b.untimed_calls > 0 && <p className="help">{b.untimed_calls} call(s) recreated from a spreadsheet are left out, since their real day and time aren't known.</p>}
    </div>
  );
}

/** How appointments on days in the dates went: overall, by how far ahead they were booked, and by lead type. */
function Appointments({ a }: { a: A }) {
  const head = <tr><th /><th>Appointments</th><th>Appt picked up</th><th>No-shows</th><th>Show rate</th><th>Presentations</th><th title="Presentations out of appts picked up">Presented</th><th>Sales</th><th>Close rate</th><th title="Sales out of presentations">Sales per presentation</th><th title="Sales out of every appointment">Sales per appt</th><th>Rescheduled</th><th>Not updated</th></tr>;
  const line = (x: A) => (
    <tr key={x.key || 'none'}>
      <td>{x.label}</td><td>{x.appointments}</td><td>{x.sat}</td><td>{x.no_show}</td><td><b>{pct(x.show_rate)}</b></td><td>{x.prezis}</td><td>{pct(x.prezi_rate)}</td><td>{x.sold}</td><td>{pct(x.close_rate)}</td><td>{pct(x.prezi_close_rate)}</td><td>{pct(x.sale_rate)}</td><td>{x.rescheduled}</td><td>{x.pending}</td>
    </tr>
  );
  return (
    <>
      <div className="card">
        <h3>Appointments</h3>
        <div className="summary-tiles">
          <div><b>{a.appointments}</b>Appointments</div>
          <div><b>{a.sat}</b>Appt picked up</div>
          <div><b>{a.no_show}</b>No-shows</div>
          <div><b>{pct(a.show_rate)}</b>Show rate</div>
          <div><b>{a.sat_no_sale}</b>Picked up, no presentation</div>
          <div><b>{a.prezis}</b>Presentations</div>
          <div><b>{pct(a.prezi_rate)}</b>Presented</div>
          <div><b>{a.prezi}</b>Presented, no sale</div>
          <div><b>{a.sold}</b>Sales</div>
          <div><b>{pct(a.close_rate)}</b>Close rate</div>
          <div><b>{pct(a.prezi_close_rate)}</b>Sales per presentation</div>
          <div><b>{pct(a.sale_rate)}</b>Sales per appt</div>
          <div><b>{a.rescheduled}</b>Rescheduled</div>
          <div><b>{a.pending}</b>Not updated yet</div>
        </div>
        <p className="help">
          Appointments on days in these dates, from the appointment buttons or your Unitrust calendar. Show rate is sat out of sat plus no-shows; presentations include the ones that sold;
          presented is presentations out of sat; close rate is sales out of sat. Rescheduled ones count on their new day.
        </p>
      </div>
      {a.by_lead_time.length > 0 && (
        <div className="card">
          <h3>By how far ahead you booked</h3>
          <div className="scroll-x"><table className="grid"><thead>{head}</thead><tbody>{a.by_lead_time.map(line)}</tbody></table></div>
          <p className="help">Days from the call you set it on to the appointment's day. Onspot appointments ran on the call itself.</p>
        </div>
      )}
      {a.by_type.length > 0 && (
        <div className="card">
          <h3>By lead type</h3>
          <div className="scroll-x"><table className="grid"><thead>{head}</thead><tbody>{a.by_type.map(line)}</tbody></table></div>
        </div>
      )}
    </>
  );
}

// ---------- Trend ----------

interface Day { day: string; dials: number; calls: number; pickups: number; appts_set: number; sat: number; no_show: number; prezis: number; sales: number }
type Sum = Omit<Day, 'day'>;
const ZERO: Sum = { dials: 0, calls: 0, pickups: 0, appts_set: 0, sat: 0, no_show: 0, prezis: 0, sales: 0 };

/** What the trend can show. Each keeps its own color wherever it's drawn; counts and rates get a chart each. */
const SERIES = [
  { key: 'dials', label: 'Dials', kind: 'count', color: 1, value: (s: Sum) => s.dials },
  { key: 'pickups', label: 'Pickups', kind: 'count', color: 2, value: (s: Sum) => s.pickups },
  { key: 'appts_set', label: 'Appts set', kind: 'count', color: 3, value: (s: Sum) => s.appts_set },
  { key: 'sat', label: 'Appt picked up', kind: 'count', color: 4, value: (s: Sum) => s.sat },
  { key: 'sales', label: 'Sales', kind: 'count', color: 5, value: (s: Sum) => s.sales },
  { key: 'pickup_rate', label: 'Pickup rate', kind: 'rate', color: 2, value: (s: Sum) => (s.calls ? s.pickups / s.calls : null) },
  { key: 'appts_per_pickup', label: 'Appts per pickup', kind: 'rate', color: 3, value: (s: Sum) => (s.pickups ? s.appts_set / s.pickups : null) },
  { key: 'show_rate', label: 'Show rate', kind: 'rate', color: 4, value: (s: Sum) => (s.sat + s.no_show ? s.sat / (s.sat + s.no_show) : null) },
  { key: 'close_rate', label: 'Close rate', kind: 'rate', color: 5, value: (s: Sum) => (s.sat ? s.sales / s.sat : null) },
] as const;
type SeriesKey = (typeof SERIES)[number]['key'];
const STARTER_SERIES: SeriesKey[] = ['dials', 'appts_set', 'pickup_rate', 'appts_per_pickup'];
type Unit = 'day' | 'week' | 'month';

/** The start of the bucket a day falls in: itself, its Monday, or the 1st of its month. */
function bucketOf(day: string, unit: Unit): string {
  if (unit === 'day') return day;
  if (unit === 'month') return `${day.slice(0, 7)}-01`;
  const d = new Date(`${day}T00:00:00`);
  return ymd(addDays(d, -((d.getDay() + 6) % 7)));
}
function nextBucket(start: string, unit: Unit): string {
  const d = new Date(`${start}T00:00:00`);
  if (unit === 'day') return ymd(addDays(d, 1));
  if (unit === 'week') return ymd(addDays(d, 7));
  return ymd(new Date(d.getFullYear(), d.getMonth() + 1, 1));
}
const bucketLabel = (start: string, unit: Unit) => {
  const d = new Date(`${start}T00:00:00`);
  if (unit === 'month') return d.toLocaleDateString([], { month: 'short', year: '2-digit' });
  return d.toLocaleDateString([], { month: 'numeric', day: 'numeric' });
};

function Trend({ days, from, to }: { days: Day[]; from: string | null; to: string }) {
  const first = from ?? days[0]?.day ?? to;
  const span = (Date.parse(`${to}T00:00:00`) - Date.parse(`${first}T00:00:00`)) / 86_400_000 + 1;
  const auto: Unit = span <= 31 ? 'day' : span <= 200 ? 'week' : 'month';
  const [picked, setPicked] = useState<Unit | 'auto'>('auto');
  const unit = picked === 'auto' ? auto : picked;
  const [shown, setShown] = useState<SeriesKey[]>(() => {
    const v = getStoredJson<unknown>('mpcrm.analytics.trend');
    const ok = Array.isArray(v) ? v.filter((k): k is SeriesKey => SERIES.some((s) => s.key === k)) : [];
    return ok.length ? ok : STARTER_SERIES;
  });
  useEffect(() => setStoredJson('mpcrm.analytics.trend', shown), [shown]);
  const [asTable, setAsTable] = useState(false);
  const toggle = (k: SeriesKey) => setShown((v) => (v.includes(k) ? v.filter((x) => x !== k) : [...v, k]));

  // Every bucket from the first to the last, empty ones too, so a quiet week shows as a dip, not a gap.
  const buckets = useMemo(() => {
    const sums = new Map<string, Sum>();
    for (const d of days) {
      const b = bucketOf(d.day, unit);
      const s = sums.get(b) ?? { ...ZERO };
      for (const k of Object.keys(ZERO) as (keyof Sum)[]) s[k] += d[k];
      sums.set(b, s);
    }
    const out: { start: string; sum: Sum }[] = [];
    for (let b = bucketOf(first, unit); b <= to && out.length < 400; b = nextBucket(b, unit)) out.push({ start: b, sum: sums.get(b) ?? { ...ZERO } });
    return out;
  }, [days, unit, first, to]);

  const counts = SERIES.filter((s) => s.kind === 'count' && shown.includes(s.key));
  const rates = SERIES.filter((s) => s.kind === 'rate' && shown.includes(s.key));
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3>Trend</h3>
        <div className="row">
          <label className="field-inline">By{' '}
            <select value={picked} onChange={(e) => setPicked(e.target.value as Unit | 'auto')} aria-label="Group by">
              <option value="auto">{`Auto (${auto})`}</option><option value="day">Day</option><option value="week">Week</option><option value="month">Month</option>
            </select>
          </label>
          <button className="btn small" onClick={() => setAsTable((v) => !v)}>{asTable ? 'Show charts' : 'Show as a table'}</button>
        </div>
      </div>
      <div className="trend-picks" role="group" aria-label="Show these">
        {SERIES.map((s) => (
          <label key={s.key} className={`trend-pick${shown.includes(s.key) ? ' on' : ''}`}>
            <input type="checkbox" checked={shown.includes(s.key)} onChange={() => toggle(s.key)} />
            <span className="swatch" style={{ background: `var(--series-${s.color})` }} />{s.label}
          </label>
        ))}
      </div>
      {buckets.every((b) => Object.values(b.sum).every((n) => n === 0)) ? <p className="muted">Nothing logged in these dates.</p>
        : asTable ? (
          <div className="scroll-x">
            <table className="grid">
              <thead><tr><th>{unit === 'day' ? 'Day' : unit === 'week' ? 'Week of' : 'Month'}</th>{SERIES.filter((s) => shown.includes(s.key)).map((s) => <th key={s.key}>{s.label}</th>)}</tr></thead>
              <tbody>
                {buckets.map((b) => (
                  <tr key={b.start}><td>{bucketLabel(b.start, unit)}</td>{SERIES.filter((s) => shown.includes(s.key)).map((s) => {
                    const v = s.value(b.sum);
                    return <td key={s.key}>{s.kind === 'rate' ? pct(v) : v}</td>;
                  })}</tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <>
            {counts.length > 0 && <LineChart title="Counts" series={counts} buckets={buckets} unit={unit} rate={false} />}
            {rates.length > 0 && <LineChart title="Rates" series={rates} buckets={buckets} unit={unit} rate />}
            {!counts.length && !rates.length && <p className="muted">Tick something above to chart it.</p>}
          </>
        )}
      <p className="help">
        Counts and rates are drawn on separate charts so a big number like dials doesn't flatten the rest. Appt picked up, show rate, sales and close rate go by the
        appointment's day. A rate with nothing to go on (no calls that {unit}) leaves a gap. Your picks are kept on this computer.
      </p>
    </div>
  );
}

type SeriesDef = (typeof SERIES)[number];

/** A small line chart: one axis, a light grid, thin lines, a dot per point, and a tooltip for the point under the mouse. */
function LineChart({ title, series, buckets, unit, rate }: { title: string; series: SeriesDef[]; buckets: { start: string; sum: Sum }[]; unit: Unit; rate: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 720, H = 220, L = 44, R = 12, T = 12, B = 28;
  const values = series.map((s) => buckets.map((b) => s.value(b.sum)));
  const max = rate ? Math.min(1, Math.max(0.05, ...values.flat().map((v) => v ?? 0)) * 1.1) : Math.max(1, ...values.flat().map((v) => v ?? 0));
  const niceMax = rate ? Math.ceil(max * 10) / 10 : niceCeil(max);
  const x = (i: number) => L + (buckets.length <= 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (buckets.length - 1));
  const y = (v: number) => T + (1 - v / niceMax) * (H - T - B);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * niceMax);
  const fmt = (v: number | null) => (v == null ? '–' : rate ? pct(v) : String(Math.round(v)));
  const every = Math.max(1, Math.ceil(buckets.length / 10));
  const path = (vs: (number | null)[]) => {
    let d = '';
    let pen = false;
    vs.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const step = buckets.length > 1 ? x(1) - x(0) : W;
  return (
    <figure className="line-chart" aria-label={`${title}: ${series.map((s) => s.label).join(', ')}`}>
      <figcaption>
        <b>{title}</b>
        <span className="legend">{series.map((s) => <span key={s.key}><i style={{ background: `var(--series-${s.color})` }} />{s.label}</span>)}</span>
      </figcaption>
      <div className="chart-box">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" onMouseLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className="grid-line" />
              <text x={L - 6} y={y(t) + 4} className="tick" textAnchor="end">{fmt(t)}</text>
            </g>
          ))}
          {buckets.map((b, i) => (i % every === 0 ? <text key={b.start} x={x(i)} y={H - 8} className="tick" textAnchor="middle">{bucketLabel(b.start, unit)}</text> : null))}
          {hover != null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} className="crosshair" />}
          {series.map((s, j) => (
            <g key={s.key} style={{ color: `var(--series-${s.color})` }}>
              <path d={path(values[j]!)} className="series-line" />
              {values[j]!.map((v, i) => (v == null ? null : <circle key={i} cx={x(i)} cy={y(v)} r={hover === i ? 4.5 : buckets.length > 60 ? 0 : 3} className="series-dot" />))}
            </g>
          ))}
          {buckets.map((b, i) => (
            <rect key={b.start} x={x(i) - step / 2} y={T} width={Math.max(step, 4)} height={H - T - B} fill="transparent" onMouseEnter={() => setHover(i)} />
          ))}
        </svg>
        {hover != null && (
          <div className="chart-tip" style={{ left: `${(x(hover) / W) * 100}%` }}>
            <b>{unit === 'week' ? 'Week of ' : ''}{bucketLabel(buckets[hover]!.start, unit)}</b>
            {series.map((s, j) => <div key={s.key}><i style={{ background: `var(--series-${s.color})` }} />{s.label} <b>{fmt(values[j]![hover] ?? null)}</b></div>)}
          </div>
        )}
      </div>
    </figure>
  );
}

/** A round number at or above n, for the top of an axis: 1, 2, 5, 10, 20, 50... */
function niceCeil(n: number): number {
  const p = 10 ** Math.floor(Math.log10(n));
  return [1, 2, 5, 10].map((m) => m * p).find((v) => v >= n) ?? 10 * p;
}

function DrillModal({ params, drill, onClose, onOpen }: { params: Record<string, string>; drill: Drill; onClose: () => void; onOpen: (id: string, list: ViewerItem[]) => void }) {
  const { toast } = useApp();
  const [d, setD] = useState<{ kind: 'calls' | 'leads'; rows: A[] } | null>(null);
  useEffect(() => {
    api.get<A>('/reports/drill', { ...params, section: drill.section, key: drill.key, metric: drill.metric }).then(setD).catch((e) => toast(e.message, 'error'));
  }, [params, drill, toast]);
  /** The leads behind this number, so the lead view can step through them. */
  const viewerList = (): ViewerItem[] =>
    (d?.rows ?? []).map((r) => ({ id: r.lead_id, name: r.lead_name || '(no name)', status: r.status ?? null, phone: r.phone_e164 ?? r.to_e164, county: r.county }));
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={drill.title}>
        <header><b>{drill.title}{d ? ` (${d.rows.length})` : ''}</b><button className="btn small" onClick={onClose}>Close <kbd>Esc</kbd></button></header>
        <div className="body">
          {d?.kind === 'calls' && (
            <table className="grid">
              <thead><tr><th>Time</th><th>Lead</th><th>County</th><th>To</th><th>Caller ID</th><th>Outcome</th><th>Dials</th><th>Talk</th></tr></thead>
              <tbody>
                {d.rows.map((c) => (
                  <tr key={c.id} className="click" onClick={() => onOpen(c.lead_id, viewerList())}>
                    <td>{c.time_known ? fmtDateTime(c.requested_at) : <span className="muted">from sheet, on or before {new Date(c.requested_at).toLocaleDateString()}</span>}</td>
                    <td>{c.lead_name}</td><td>{c.county ?? ''}</td><td>{fmtPhone(c.to_e164)}</td><td>{c.from_label ?? ''}</td>
                    <td>{c.outcome ?? 'no outcome'}</td><td>{c.dials}</td><td>{c.talk_seconds ? `${Math.round(c.talk_seconds / 60)} min` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {d?.kind === 'leads' && (
            <table className="grid">
              <thead><tr><th>Lead</th><th>Phone</th><th>County</th><th>Batch</th><th>Type</th><th>Price</th><th>Status</th><th>Attempts</th></tr></thead>
              <tbody>
                {d.rows.map((l) => (
                  <tr key={l.lead_id} className="click" onClick={() => onOpen(l.lead_id, viewerList())}>
                    <td>{l.lead_name || '(no name)'}</td><td>{fmtPhone(l.phone_e164)}</td><td>{l.county ?? ''}</td><td>{l.batch_name}</td>
                    <td>{l.lead_type ?? ''}</td><td>{fmtMoney(l.price_cents)}</td><td>{l.status?.replace('_', ' ') ?? ''}</td><td>{l.attempts_total}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {d && !d.rows.length && <div className="empty">Nothing here.</div>}
        </div>
      </div>
    </div>
  );
}
