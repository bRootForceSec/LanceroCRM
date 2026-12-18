import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, fmtDateTime, fmtPhone, type CallerNumber } from '../api';
import { useApp } from '../App';
import { todayRange, ymd } from '../when';
import { NewNumberDialog } from '../components/NewNumber';
import { SpamBadge, SpamCheckDialog, type SpamCheck } from '../components/SpamCheck';

// The numbers you call from: how each is doing, and the reputation checks you do by hand.
// The app never switches numbers by itself.

interface Stats {
  id: string;
  calls_today: number; dials_today: number; calls_7d: number; dials_7d: number; contacts_7d: number;
  calls_30d: number; dials_30d: number; appointments: number; contact_rate_7d: number | null;
}
interface Check { item: string; label: string; checked_on: string | null; result: 'ok' | 'problem' | null; note: string | null }

function Checklist({ n }: { n: CallerNumber }) {
  const { toast } = useApp();
  const [items, setItems] = useState<Check[]>([]);
  useEffect(() => void api.get<Check[]>(`/numbers/${n.id}/checks`).then(setItems), [n.id]);
  const save = async (c: Check, patch: Partial<Check>) => {
    try {
      const next = { ...c, ...patch };
      setItems(await api.post<Check[]>(`/numbers/${n.id}/checks`, { item: c.item, checked_on: next.checked_on || null, result: next.result, note: next.note }));
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const today = ymd(new Date());
  return (
    <table className="grid checklist" aria-label={`Reputation checklist for ${n.label ?? n.e164}`}>
      <thead><tr><th>Check</th><th>Date done</th><th>Result</th><th>Note</th></tr></thead>
      <tbody>
        {items.map((c) => (
          <tr key={c.item}>
            <td>{c.label}</td>
            <td className="nowrap">
              <input type="date" value={c.checked_on ?? ''} onChange={(e) => save(c, { checked_on: e.target.value || null })} aria-label={`Date for ${c.label}`} />
              {!c.checked_on && <button className="btn small" onClick={() => save(c, { checked_on: today, result: 'ok' })}>Done today</button>}
            </td>
            <td>
              <select value={c.result ?? ''} disabled={!c.checked_on} onChange={(e) => save(c, { result: (e.target.value || null) as Check['result'] })} aria-label={`Result for ${c.label}`}>
                <option value="">–</option><option value="ok">OK</option><option value="problem">Problem</option>
              </select>
            </td>
            <td><input defaultValue={c.note ?? ''} placeholder="optional" onBlur={(e) => e.target.value !== (c.note ?? '') && save(c, { note: e.target.value })} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function NumbersPage() {
  const { meta, reloadMeta, toast } = useApp();
  /** New number: open, replacing this number (or none). */
  const [buying, setBuying] = useState<{ replaces: CallerNumber | null } | null>(null);
  const [number, setNumber] = useState('');
  const [label, setLabel] = useState('');
  const [stats, setStats] = useState<Map<string, Stats>>(new Map());
  const [open, setOpen] = useState<string | null>(null);
  const [spamChecks, setSpamChecks] = useState<Record<string, SpamCheck>>({});
  const [checking, setChecking] = useState<CallerNumber | null>(null);
  const loadSpamChecks = useCallback(() => {
    api.get<Record<string, SpamCheck>>('/numbers/spam-checks').then(setSpamChecks, (e: Error) => toast(`Couldn't load the spam checks: ${e.message}`, 'error'));
  }, [toast]);
  useEffect(loadSpamChecks, [loadSpamChecks]);
  useEffect(() => {
    api.get<Stats[]>('/numbers/stats', { today_from: todayRange().from }).then((r) => setStats(new Map(r.map((x) => [x.id, x])))).catch(() => {}); // stats are extra; the numbers list still shows
  }, [meta?.numbers]);

  const add = async () => {
    try {
      await api.post('/numbers', { number, label: label || null });
      setNumber('');
      setLabel('');
      await reloadMeta();
      toast('Number added');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const update = async (n: CallerNumber, patch: Record<string, unknown>) => {
    try {
      await api.post(`/numbers/${n.id}`, patch);
      await reloadMeta();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const current = (meta?.numbers ?? []).filter((n) => n.status !== 'retired');
  const old = (meta?.numbers ?? []).filter((n) => n.status === 'retired');
  const numbersTable = (list: CallerNumber[]) => (
      <table className="grid">
        <thead><tr><th>Label</th><th>Number</th><th>Today calls / dials</th><th>7 days calls / dials</th><th>Pick-up rate, 7 days</th><th>30 days calls / dials</th><th>Appointments set</th><th>Status</th><th>Reputation</th><th>Added</th><th></th></tr></thead>
        <tbody>
          {list.map((n) => {
            const st = stats.get(n.id);
            return (
            <Fragment key={n.id}>
            <tr>
              <td>
                {/* Saved when you leave the box; blank is fine. */}
                <input className="label-edit" aria-label={`Label for ${fmtPhone(n.e164)}`} defaultValue={n.label ?? ''} placeholder="Add a label" maxLength={60}
                  onBlur={(e) => { if (e.target.value.trim() !== (n.label ?? '')) void update(n, { label: e.target.value }); }}
                  onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
              </td>
              <td>{fmtPhone(n.e164)}</td>
              <td>{st ? `${st.calls_today} / ${st.dials_today}` : ''}</td>
              <td>{st ? `${st.calls_7d} / ${st.dials_7d}` : ''}</td>
              <td>{st?.contact_rate_7d != null ? `${Math.round(st.contact_rate_7d * 100)}%` : '–'}</td>
              <td>{st ? `${st.calls_30d} / ${st.dials_30d}` : ''}</td>
              <td>{st?.appointments ?? ''}</td>
              <td>
                {n.status}{n.retired_at && <span className="muted"> {fmtDateTime(n.retired_at)}</span>}
                {n.released_at && <div className="muted small">given back to Twilio {fmtDateTime(n.released_at)}</div>}
                {n.release_after && (
                  <div className="muted small">
                    callbacks ring here until {fmtDateTime(n.release_after)}, then it goes back to Twilio{' '}
                    <button className="btn small" onClick={() => api.post(`/phone/numbers/${n.id}/keep`, {}).then(reloadMeta, (e: Error) => toast(e.message, 'error'))}>Keep it</button>
                  </div>
                )}
              </td>
              <td>
                <div><SpamBadge check={spamChecks[n.id]} /></div>
                <select value={n.reputation_status} onChange={(e) => update(n, { reputation_status: e.target.value })} disabled={n.status === 'retired'}>
                  <option value="unchecked">Unchecked</option><option value="clear">Clear</option>
                  <option value="flagged">Flagged</option><option value="investigating">Investigating</option>
                </select>
                {n.reputation_updated_at && <span className="muted"> {fmtDateTime(n.reputation_updated_at)}</span>}
              </td>
              <td>{fmtDateTime(n.acquired_at)}</td>
              <td>
                {n.status === 'retired' ? (
                  !n.released_at && <button className="btn small" onClick={() => update(n, { status: 'active' })}>Reactivate</button>
                ) : (
                  <button className="btn small danger" onClick={() => {
                    const booked = st?.appointments ?? 0;
                    if (booked && !window.confirm(`${booked} appointment(s) were set from this number. Those leads may call it back. Retire it anyway?`)) return;
                    const reason = window.prompt('Why retire this number? (history is kept)');
                    if (reason !== null) void update(n, { status: 'retired', retire_reason: reason });
                  }}>Retire</button>
                )}
                {n.status !== 'retired' && <button className="btn small" onClick={() => setChecking(n)} title="ARMOR's free check: test calls to AT&T, T-Mobile and Verizon phones">Check for spam</button>}
                {n.status !== 'retired' && <button className="btn small" onClick={() => setBuying({ replaces: n })} title="Buy a new number and retire this one as burned">Replace</button>}
                <button className="btn small" onClick={() => setOpen(open === n.id ? null : n.id)} aria-expanded={open === n.id}>Checklist</button>
                {n.retire_reason && n.status === 'retired' && <div className="muted small">{n.retire_reason}</div>}
              </td>
            </tr>
            {open === n.id && (
              <tr><td colSpan={11}><Checklist n={n} /></td></tr>
            )}
            </Fragment>
            );
          })}
        </tbody>
      </table>
  );

  return (
    <>
      <div className="card">
        <h2>Your caller ID numbers</h2>
        <p className="help">
          The numbers you call from. Each call records which one you used. "Check for spam" has ARMOR place free test calls to AT&T, T-Mobile and Verizon phones and fills in the result; "Checklist" keeps the dates of the reputation checks.
          {' New number buys one on Twilio; "Replace" on a number buys one and retires that number as burned (a Twilio number keeps ringing here for 14 days, then goes back to Twilio).'}
        </p>
        {checking && <SpamCheckDialog n={checking} onClose={() => setChecking(null)} onChanged={() => { loadSpamChecks(); void reloadMeta(); }} />}
        {buying && <NewNumberDialog replaces={buying.replaces} onDone={() => setBuying(null)} onClose={() => setBuying(null)} />}
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <label className="field"><span>Number</span><input value={number} onChange={(e) => setNumber(e.target.value)} placeholder="(614) 555-0199" /></label>
          <label className="field"><span>Label</span><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Sideline" /></label>
          <button className="btn primary" onClick={add} disabled={!number.trim()}>Add number</button>
          <button className="btn" onClick={() => setBuying({ replaces: null })}>New number</button>
        </div>
      </div>
      {numbersTable(current)}
      {current.length === 0 && <div className="empty">No numbers in use.</div>}
      {old.length > 0 && (
        <details className="card old-numbers">
          <summary>Old numbers ({old.length})</summary>
          <p className="help">Numbers you retired. Their calls stay in your history; Reactivate puts one back in use.</p>
          {numbersTable(old)}
        </details>
      )}
    </>
  );
}
