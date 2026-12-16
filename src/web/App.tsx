import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { notify } from './notifications';
import { NotificationsBell } from './components/Notifications';
import knight from './assets/lancero-knight.png';
import { api, ApiError, type AddResult, type Meta, type SkippedLead } from './api';
import { StreakBadge } from './components/Streak';
import { TIER_NAMES, tierProgress, type Tiers } from '../shared/streak';
import { CALL_LIST_CHANGED, SkippedDialog } from './components/CallListDialogs';
import { CallingPage, OPENED_KEY } from './pages/CallingPage';
import { ImportPage } from './pages/ImportPage';
import { LeadsPage } from './pages/LeadsPage';
import { CallsPage } from './pages/CallsPage';
import { NumbersPage } from './pages/NumbersPage';
import { SettingsPage } from './pages/SettingsPage';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { UpdateBar } from './components/UpdateBar';
import { CallbackAlerts } from './components/CallbackAlerts';
import { CallBar } from './components/CallBar';
import { buildKeyMap, type CallingSettingsResponse, type KeyMap } from './shortcuts';
import { getStored, getStoredJson, setStored, setStoredJson } from './storage';
import { todayRange, ymd } from './when';
import { describeFunnelCount, type FunnelStep, type FunnelStepDef } from '../shared/funnel';
import { leadIdInText } from '../shared/leadLink';

export type Page = 'calling' | 'analytics' | 'import' | 'leads' | 'calls' | 'numbers' | 'settings';
const PAGES: { key: Page; label: string }[] = [
  { key: 'calling', label: 'Calling' },
  { key: 'analytics', label: 'Analytics' },
  { key: 'leads', label: 'Leads' },
  { key: 'calls', label: 'Call history' },
  // Import lives inside Leads (its "Import leads" button); it keeps its own page so links and go('import') still work.
  { key: 'import', label: 'Import' },
  { key: 'numbers', label: 'Numbers' },
  { key: 'settings', label: 'Settings' },
];
/** Pages that moved: an old link or a remembered page lands on where it went. */
const MOVED: Record<string, Page> = { reports: 'analytics', data: 'settings' };

export interface ToastAction { label: string; run: () => void }

interface Ctx {
  meta: Meta | null;
  reloadMeta: () => Promise<void>;
  /** A short message at the bottom. With `action`, it has a button and stays longer. */
  toast: (msg: string, kind?: 'ok' | 'error', action?: ToastAction) => void;
  /** Says how many leads went on the call list, and offers the ones a never-dial tag kept off. */
  reportAdded: (r: AddResult, what?: string) => void;
  go: (p: Page) => void;
  statsVersion: number;
  bumpStats: () => void;
  calling: CallingSettingsResponse | null;
  setCalling: (c: CallingSettingsResponse) => void;
  keys: KeyMap;
  /** Opens a lead on the Calling page. */
  openLead: (leadId: string) => void;
}
const AppCtx = createContext<Ctx>(null as unknown as Ctx);
export const useApp = () => useContext(AppCtx);

function pageFromHash(): Page {
  const raw = location.hash.replace('#', '');
  const h = (MOVED[raw] ?? raw) as Page;
  return PAGES.some((p) => p.key === h) ? h : 'calling';
}

export function App() {
  const [page, setPage] = useState<Page>(pageFromHash());
  const [meta, setMeta] = useState<Meta | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [toastMsg, setToast] = useState<{ msg: string; kind: 'ok' | 'error'; action?: ToastAction } | null>(null);
  const [skipped, setSkipped] = useState<SkippedLead[] | null>(null);
  const [statsVersion, setStatsVersion] = useState(0);
  const [calling, setCalling] = useState<CallingSettingsResponse | null>(null);
  const keys = useMemo(() => buildKeyMap(calling, meta?.buttons ?? []), [calling, meta]);

  const reloadMeta = useCallback(async () => {
    try {
      setMeta(await api.get<Meta>('/meta'));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setAuthError(e.message);
    }
  }, []);
  useEffect(() => void reloadMeta(), [reloadMeta]);

  const toast = useCallback((msg: string, kind: 'ok' | 'error' = 'ok', action?: ToastAction) => {
    setToast({ msg, kind, action });
    // Error messages vanish after a few seconds: the bell keeps them.
    if (kind === 'error') notify(msg, 'error');
    window.setTimeout(() => setToast((t) => (t?.msg === msg ? null : t)), action ? 10000 : kind === 'error' ? 6000 : 2500);
  }, []);
  const reportAdded = useCallback((r: AddResult, what?: string) => {
    const extra = [
      r.already ? `${r.already} already on it` : '',
      r.not_callable ? `${r.not_callable} can't be called (not added)` : '',
      r.skipped.length ? `${r.skipped.length} skipped` : '',
    ].filter(Boolean).join(', ');
    const msg = `${what ?? `${r.added} lead${r.added === 1 ? '' : 's'} added to the call list`}${extra ? `; ${extra}` : ''}`;
    toast(msg, 'ok', r.skipped.length ? { label: 'See skipped', run: () => setSkipped(r.skipped) } : undefined);
  }, [toast]);
  useEffect(() => {
    api.get<CallingSettingsResponse>('/settings/calling').then(setCalling).catch((e: Error) => toast(`Couldn't load calling settings: ${e.message}`, 'error'));
  }, [toast]);
  const go = (p: Page) => {
    location.hash = p;
    setPage(p);
  };
  const openLead = useCallback((leadId: string) => {
    // Shown beside your calling list without changing it; "Back to list" returns to the lead you were on.
    const was = getStored('mpcrm.selectedLead');
    const prev = getStoredJson<{ leadId: string; backTo: string | null }>(OPENED_KEY);
    const backTo = prev && prev.leadId === was ? prev.backTo : was;
    setStoredJson(OPENED_KEY, { leadId, backTo: backTo === leadId ? null : backTo });
    setStored('mpcrm.selectedLead', leadId);
    window.dispatchEvent(new CustomEvent('mpcrm:open-lead', { detail: leadId }));
    location.hash = 'calling';
    setPage('calling');
  }, []);

  // #lead/<id>: a lead link (shared/leadLink.ts) opens that lead on the Calling page.
  useEffect(() => {
    const f = () => {
      const leadId = leadIdInText(location.hash);
      if (leadId) openLead(leadId);
      else setPage(pageFromHash());
    };
    f();
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, [openLead]);

  if (authError) {
    return (
      <div className="empty">
        <h2>Open the app from its start link</h2>
        <p>{authError}</p>
        <p className="help">Open LanceroCRM with its Start file, or from your app menu. If you started it with npm start, use the link printed in the terminal (it looks like http://127.0.0.1:5170/?t=…).</p>
      </div>
    );
  }

  return (
    <AppCtx.Provider value={{ meta, reloadMeta, toast, reportAdded, go, statsVersion, bumpStats: () => setStatsVersion((v) => v + 1), calling, setCalling, keys, openLead }}>
      <div className="app">
        <div className="topbar">
          <span className="brand"><img className="brand-mark" src={knight} alt="" /><span>Lancero<b>CRM</b></span></span>
          <nav>
            {PAGES.filter((p) => p.key !== 'import').map((p) => (
              <button key={p.key} className={page === p.key || (page === 'import' && p.key === 'leads') ? 'active' : ''} onClick={() => go(p.key)}>
                {p.label}
              </button>
            ))}
          </nav>
          <TodayStats />
        </div>
        <CallBar />
        <UpdateBar />
        <div className="page" style={page === 'calling' ? { padding: 0, overflow: 'hidden' } : undefined}>
          {page === 'calling' && <CallingPage />}
          {page === 'analytics' && <AnalyticsPage />}
          {page === 'import' && <ImportPage />}
          {page === 'leads' && <LeadsPage />}
          {page === 'calls' && <CallsPage />}
          {page === 'numbers' && <NumbersPage />}
          {page === 'settings' && <SettingsPage />}
        </div>
        <CallbackAlerts />
        {toastMsg && (
          <div className={`toast ${toastMsg.kind === 'error' ? 'error' : ''}`} role="status">
            {toastMsg.msg}
            {toastMsg.action && <button type="button" className="btn small" onClick={() => { toastMsg.action!.run(); setToast(null); }}>{toastMsg.action.label}</button>}
          </div>
        )}
        {skipped && <SkippedDialog leads={skipped} onClose={() => setSkipped(null)} onAdded={() => window.dispatchEvent(new Event(CALL_LIST_CHANGED))} toast={toast} />}
      </div>
    </AppCtx.Provider>
  );
}

interface Stats {
  attempts: number;
  dials: number;
  unique_leads: number;
  human_contacts: number;
  appointments: number;
  callbacks: number;
  goals: { dials: number | null };
  /** Streak tiers: bronze to platinum minimums for pickups, appts set and presentations. */
  tiers?: Tiers;
  /** How today's Unitrust appointments went (null until the extension has sent any). */
  appts: { appointments: number; sat: number; prezis: number; sold: number; no_show: number; rescheduled: number; pending: number } | null;
  /** Your funnel steps, in your order, and what your formula steps counted today (by step id). */
  steps: FunnelStepDef[];
  formula_counts: Record<string, number>;
}

/** The counts on appointments (on their day), shown only on days that have some. */
// Presentations always show (with the next tier); sat and sales only on days with appointments.
const APPT_MEASURES: ReadonlySet<FunnelStep> = new Set(['sat', 'sales']);

type TodayMeasure = 'dials' | 'leads_called' | 'pickups' | 'appts_set' | 'sat' | 'prezis' | 'sales' | 'no_show';
interface TodayLead { lead_id: string; name: string; lead_type: string | null; phone_e164: string | null; what: string | null; at: string | null; calls: number; dials: number }

function TodayStats() {
  const { statsVersion, calling } = useApp();
  const [s, setS] = useState<Stats | null>(null);
  /** The number clicked, whose leads are listed. */
  const [open, setOpen] = useState<{ measure: TodayMeasure; label: string } | null>(null);
  useEffect(() => {
    const load = () => api.get<Stats>('/stats/today', { ...todayRange(), day: ymd(new Date()) }).then(setS).catch(() => {}); // refreshed often; the last numbers stay up until the next one works
    void load();
    // Unitrust results arrive from the extension, not from this window, so look again every minute.
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [statsVersion, calling]);
  if (!s) return null;
  const g = s.goals ?? { dials: null };
  /** Where a number stands on its streak tiers today (null when none are set). */
  const tierNote = (n: number, key: keyof Tiers) => {
    const mins = s.tiers?.[key];
    return mins?.some((x) => x != null) ? tierProgress(n, mins) : null;
  };
  /** A number you can click to list today's leads behind it, with its daily goal or next tier when it has one. */
  const Stat = ({ label, n, goal = null, tier = null, measure, title }: { label: string; n: number; goal?: number | null; tier?: ReturnType<typeof tierProgress> | null; measure: TodayMeasure; title?: string }) => {
    const tierWords = tier ? (tier.next ? ` ${tier.at! - n} more for ${tier.next}.` : ' Platinum reached.') : '';
    const goalWords = goal ? (n >= goal ? ` Goal of ${goal} hit.` : ` ${goal - n} more for your goal of ${goal}.`) : '';
    return (
      <button type="button" className={`stat${goal && n >= goal ? ' goal-met' : ''}`} title={title ?? `Today's ${label.toLowerCase()}: click to see the leads.${goalWords}${tierWords}`}
        onClick={() => setOpen({ measure, label })}>
        {label} <b>{n}</b>
        {goal ? (
          // The daily goal as a bar too: fills toward it, full and shining once it's hit.
          <span className={`tier-meter goal${n >= goal ? ' done' : ''}`} aria-hidden="true">
            <span className="fill" style={{ width: `${Math.min(100, Math.round((n / goal) * 100))}%` }} />
          </span>
        ) : null}
        {tier && (
          // A small medal: the bar fills toward the next tier's color; full and shining at platinum.
          <span className={`tier-meter g-${tier.next ? TIER_NAMES.indexOf(tier.next as (typeof TIER_NAMES)[number]) + 1 : 4}${tier.next ? '' : ' done'}`} aria-hidden="true">
            <span className="fill" style={{ width: `${Math.round(tier.pct * 100)}%` }} />
          </span>
        )}
      </button>
    );
  };
  const a = s.appts;
  /** One step's number today. */
  const show = (st: FunnelStepDef) => {
    if (st.count.by !== 'measure') return <span key={st.id} title={`Today: ${describeFunnelCount(st.count)}`}>{st.name} <b>{s.formula_counts[st.id] ?? 0}</b></span>;
    switch (st.count.measure) {
      case 'dials': return <Stat key={st.id} label={st.name} n={s.dials} goal={g.dials} measure="dials" />;
      case 'leads_called': return <Stat key={st.id} label={st.name} n={s.unique_leads} measure="leads_called" title="People called (one lead can get several dials): click to see them" />;
      case 'pickups': return <Stat key={st.id} label={st.name} n={s.human_contacts} tier={tierNote(s.human_contacts, 'pickups')} measure="pickups" />;
      case 'appts_set': return <Stat key={st.id} label={st.name} n={s.appointments} tier={tierNote(s.appointments, 'appts')} measure="appts_set" />;
      case 'sat': return <Stat key={st.id} label={st.name} n={a?.sat ?? 0} measure="sat" />;
      case 'prezis': return <Stat key={st.id} label={st.name} n={a?.prezis ?? 0} tier={tierNote(a?.prezis ?? 0, 'prezis')} measure="prezis" />;
      case 'sales': return <Stat key={st.id} label={st.name} n={a?.sold ?? 0} measure="sales" />;
    }
  };
  const onAppts = (st: FunnelStepDef) => st.count.by === 'measure' && APPT_MEASURES.has(st.count.measure);
  return (
    <>
    <div className="stats" title="Today, from your logged calls. Click a number to see its leads. Set daily goals in Settings → Calling.">
      {/* The same steps as the funnel on the Calling screen. */}
      {s.steps.filter((st) => !onAppts(st)).map(show)}
      <StreakBadge />
      <NotificationsBell />
      {/* Only on days with appointments, so it takes no room on a short screen otherwise. */}
      {a && a.appointments > 0 && (
        <span
          className="appt-stats"
          title={`Today's appointments (${a.appointments}): from the appointment buttons you press, or the Unitrust calendar when the extension sees a change.${a.pending ? ` ${a.pending} not updated yet.` : ''}${a.rescheduled ? ` ${a.rescheduled} rescheduled.` : ''}`}
        >
          {s.steps.filter(onAppts).map(show)}
          <Stat label="No-shows" n={a.no_show} measure="no_show" />
        </span>
      )}
    </div>
    {open && <TodayLeadsDialog measure={open.measure} label={open.label} onClose={() => setOpen(null)} />}
    </>
  );
}

/** Today's leads behind a number in the top bar. Clicking one opens it on the Calling screen, beside your list. */
function TodayLeadsDialog({ measure, label, onClose }: { measure: TodayMeasure; label: string; onClose: () => void }) {
  const { openLead, toast } = useApp();
  const [rows, setRows] = useState<TodayLead[] | null>(null);
  useEffect(() => {
    api.get<TodayLead[]>('/stats/today/leads', { ...todayRange(), day: ymd(new Date()), measure }).then(setRows).catch((e: Error) => {
      toast(e.message, 'error');
      setRows([]);
    });
  }, [measure, toast]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  const appt = measure === 'sat' || measure === 'prezis' || measure === 'sales' || measure === 'no_show';
  const time = (at: string | null) => {
    if (!at) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(at)) return 'Today';
    // An appointment's time is the lead's wall clock ("2026-11-30T14:00"); a call's is a real instant.
    return appt ? at.slice(11, 16) : new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  };
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal today-leads" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={`Today: ${label}`}>
        <header><b>Today: {label}{rows ? ` (${rows.length} lead${rows.length === 1 ? '' : 's'})` : ''}</b><button className="btn small" onClick={onClose}>Close <kbd>Esc</kbd></button></header>
        <div className="body">
          {!rows ? <div className="empty">Loading…</div> : rows.length === 0 ? <div className="empty">No leads yet today.</div> : (
            <table className="grid">
              <thead><tr><th>Lead</th><th>Type</th><th>{appt ? 'Result' : 'Last outcome'}</th><th>{appt ? 'Appointment' : 'Last call'}</th>{!appt && <th>Dials</th>}</tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.lead_id} className="click" onClick={() => { onClose(); openLead(r.lead_id); }} title="Open on the Calling screen">
                    <td>{r.name || '(no name)'}</td><td>{r.lead_type ?? ''}</td><td>{r.what ?? 'Not updated yet'}</td><td>{time(r.at)}</td>{!appt && <td>{r.dials}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="help">Click a lead to open it on the Calling screen. Your call list stays as it is; "Back to list" returns to it.</p>
        </div>
      </div>
    </div>
  );
}
