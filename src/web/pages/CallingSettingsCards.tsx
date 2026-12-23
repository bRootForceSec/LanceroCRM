import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useApp } from '../App';
import { chime } from '../components/CallbackAlerts';
import {
  buildKeyMap, conflicts, keyLabel, normKey, RESERVED, type CallingSettingsResponse,
} from '../shortcuts';
import { type CallingSettings, type ShortcutAction } from '../../shared/callingSettings';
import { TIER_METRICS, TIER_NAMES } from '../../shared/streak';

// Settings for the Calling screen: dialing, goals, alerts and shortcuts.

/** Counts saves, so an answer that comes back after a newer save started doesn't put the older settings back. */
let saveSeq = 0;

export function useSave() {
  const { calling, setCalling, toast } = useApp();
  return async (next: CallingSettings) => {
    if (!calling) return;
    const seq = ++saveSeq;
    setCalling({ ...calling, settings: next });
    try {
      const saved = await api.put<CallingSettingsResponse>('/settings/calling', next);
      if (seq === saveSeq) setCalling(saved);
    } catch (e: any) {
      toast(e.message, 'error');
      if (seq === saveSeq) setCalling(calling);
    }
  };
}

/** A number input that saves when you leave it. Blank means "none" when allowBlank. */
function NumberField({ value, onSave, min = 0, allowBlank, width = 90 }: { value: number | null; onSave: (n: number | null) => void; min?: number; allowBlank?: boolean; width?: number }) {
  const [v, setV] = useState(value == null ? '' : String(value));
  useEffect(() => setV(value == null ? '' : String(value)), [value]);
  const commit = () => {
    if (v.trim() === '') return allowBlank ? onSave(null) : setV(String(value ?? ''));
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < min) return setV(String(value ?? ''));
    if (n !== value) onSave(n);
  };
  return <input type="number" min={min} value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} style={{ width }} />;
}

/** A follow-up plan typed as "15m, 1d@09:00, 3d". A plan that isn't understood is not saved. */
export function CallingCard() {
  const { calling } = useApp();
  const save = useSave();
  const [perm, setPerm] = useState(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  const s = calling?.settings;
  if (!s) return null;
  const set = (patch: Partial<CallingSettings>) => save({ ...s, ...patch });

  return (
    <div className="card">
      <h2>Calling</h2>
      <div className="settings-grid">
        <label>Dial button (<kbd>{keyLabel(calling.settings.shortcuts.actions.dial?.[0] ?? 'c')}</kbd>)</label>
        <span className="choices">
          {([
            ['copy', 'Copy the number', 'Paste it into Sideline or your dialer.'],
            ['computer', 'Call from this computer', 'Calls go out through Twilio with your headset, and ring and talk time fill in by themselves. Set up Twilio below; until then a practice phone stands in.'],
          ] as const).map(([v, label, help]) => (
            <label key={v} className="choice">
              <input type="radio" name="dial_method" checked={s.dial_method === v} onChange={() => set({ dial_method: v })} />
              <span><b>{label}</b><br /><span className="help">{help}</span></span>
            </label>
          ))}
        </span>

        {s.dial_method === 'computer' && (
          <>
            <label>Pause between calls</label>
            <span>
              <label className="choice-inline">
                <input type="checkbox" checked={s.call_cooldown} onChange={(e) => set({ call_cooldown: e.target.checked })} /> wait 5 to 6 seconds after each call before the next one goes out
              </label>{' '}
              <b className="recommended">Highly recommended: keep this on.</b>
              <br />
              <span className="help">
                Each wait is a slightly different length, and you won't see it unless you call during it: then the call bar counts down and calls by itself (Hang up calls it off).
                {!s.call_cooldown && <span className="warn"> It's off: calls go out back to back.</span>}
              </span>
            </span>
          </>
        )}

        <label>Daily dial goal</label>
        <span>
          <span className="row">Dials <NumberField value={s.goals.dials} allowBlank onSave={(n) => set({ goals: { ...s.goals, dials: n } })} /></span>
          <span className="help">Hit it and the day counts for your streak (Analytics → Streak).</span>
        </span>

        <label>Streak tiers</label>
        <span>
          <table className="grid tiers-table" aria-label="Streak tiers">
            <thead><tr><th />{TIER_NAMES.map((t) => <th key={t} className={`tier-head t-${t.toLowerCase()}`}>{t}</th>)}</tr></thead>
            <tbody>
              {TIER_METRICS.map((m) => (
                <tr key={m.key}>
                  <td>{m.label}</td>
                  {TIER_NAMES.map((t, i) => (
                    <td key={t}>
                      <NumberField value={s.tiers[m.key][i] ?? null} allowBlank width={70}
                        onSave={(n) => set({ tiers: { ...s.tiers, [m.key]: s.tiers[m.key].map((x, j) => (j === i ? n : x)) } })} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <span className="help">The minimum for each tier. A day you hit your dials gets the lowest tier all three reach; each tier needs a higher number than the one before.</span>
        </span>

        <label>Callback and appointment alerts</label>
        <span>
          <label className="choice-inline"><input type="checkbox" checked={s.alerts.desktop} onChange={(e) => set({ alerts: { ...s.alerts, desktop: e.target.checked } })} /> desktop notification</label>{' '}
          {s.alerts.desktop && perm !== 'granted' && perm !== 'unsupported' && (
            <button className="btn small" onClick={async () => setPerm(await Notification.requestPermission())}>Allow notifications</button>
          )}
          {perm === 'denied' && <span className="warn"> Notifications are blocked in the browser. Allow them for this site in the browser's settings.</span>}
          <br />
          <label className="choice-inline"><input type="checkbox" checked={s.alerts.sound} onChange={(e) => set({ alerts: { ...s.alerts, sound: e.target.checked } })} /> sound</label>{' '}
          <button className="btn small" onClick={chime}>Play it</button>
          <br />
          Alert <NumberField value={s.alerts.minutes_before} onSave={(n) => set({ alerts: { ...s.alerts, minutes_before: n ?? 0 } })} width={70} /> minutes before a callback is due
          <br />
          Alert <NumberField value={s.alerts.appt_minutes_before} allowBlank onSave={(n) => set({ alerts: { ...s.alerts, appt_minutes_before: n } })} width={70} /> minutes before an appointment
          <span className="help"> (leave it empty for no appointment alerts)</span>
          <br />
          <span className="help"> (only while the app is open)</span>
        </span>
      </div>
    </div>
  );
}

export function ShortcutsCard() {
  const { calling, meta } = useApp();
  const save = useSave();
  const [capture, setCapture] = useState<{ kind: 'action'; id: ShortcutAction; index: number } | { kind: 'outcome'; id: string } | null>(null);
  const km = useMemo(() => buildKeyMap(calling, meta?.buttons ?? []), [calling, meta]);
  const clash = useMemo(() => conflicts(km), [km]);
  const s = calling?.settings;

  useEffect(() => {
    if (!capture || !s) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') return setCapture(null);
      if (RESERVED.has(e.key)) return;
      const k = normKey(e.key);
      if (capture.kind === 'action') {
        const cur = [...(km.actions[capture.id] ?? [])];
        cur[capture.index] = k;
        void save({ ...s, shortcuts: { ...s.shortcuts, actions: { ...s.shortcuts.actions, [capture.id]: [...new Set(cur)] } } });
      } else {
        void save({ ...s, shortcuts: { ...s.shortcuts, outcomes: { ...s.shortcuts.outcomes, [capture.id]: k } } });
      }
      setCapture(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [capture, s, km, save]);

  if (!s || !calling) return null;
  const setAction = (a: ShortcutAction, keys: string[]) => save({ ...s, shortcuts: { ...s.shortcuts, actions: { ...s.shortcuts.actions, [a]: keys } } });
  const who = (k: string) =>
    (clash.get(k) ?? []).map((w) => (w.startsWith('outcome:') ? meta?.buttons.find((b) => `outcome:${b.id}` === w)?.label : calling.actions[w as ShortcutAction]?.label)).filter(Boolean);
  const Key = ({ k, onClick, onRemove, waiting }: { k: string; onClick: () => void; onRemove?: () => void; waiting: boolean }) => (
    <span className={`chip ${clash.has(k) ? 'clash' : ''}`} title={clash.has(k) ? `Also used by: ${who(k).join(', ')}` : 'Click to change'}>
      <button className="keycap" onClick={onClick}>{waiting ? 'press a key…' : keyLabel(k)}</button>
      {onRemove && <button onClick={onRemove} aria-label={`Remove ${keyLabel(k)}`}>×</button>}
    </span>
  );

  return (
    <div className="card">
      <h2>Keyboard shortcuts</h2>
      <p className="help">Click a key to change it, then press the new key (Esc to keep the old one). Shortcuts work when you're not typing in a box. Enter saves and Esc cancels; those can't be changed.</p>
      {clash.size > 0 && <p className="warn">Some keys do two things (marked in orange). The action wins over a button, and of two buttons the first one showing wins.</p>}
      <table className="grid shortcuts">
        <tbody>
          {(Object.keys(calling.actions) as ShortcutAction[]).map((a) => {
            const keys = km.actions[a] ?? [];
            return (
              <tr key={a}>
                <td>{calling.actions[a].label}</td>
                <td>
                  {keys.map((k, i) => (
                    <Key key={`${k}-${i}`} k={k} waiting={capture?.kind === 'action' && capture.id === a && capture.index === i}
                      onClick={() => setCapture({ kind: 'action', id: a, index: i })}
                      onRemove={keys.length > 1 ? () => setAction(a, keys.filter((_, j) => j !== i)) : undefined} />
                  ))}
                  {keys.length < 5 && (
                    capture?.kind === 'action' && capture.id === a && capture.index === keys.length
                      ? <span className="chip"><button className="keycap">press a key…</button></span>
                      : <button className="btn small" onClick={() => setCapture({ kind: 'action', id: a, index: keys.length })}>+ key</button>
                  )}
                </td>
              </tr>
            );
          })}
          {meta?.buttons.filter((b) => !b.hidden).map((b) => {
            const k = km.outcomeKey[b.id];
            const waiting = capture?.kind === 'outcome' && capture.id === b.id;
            return (
              <tr key={b.id}>
                <td>Button: {b.label}</td>
                <td>
                  {k || waiting ? (
                    <Key k={k ?? ''} waiting={waiting} onClick={() => setCapture({ kind: 'outcome', id: b.id })}
                      onRemove={k ? () => save({ ...s, shortcuts: { ...s.shortcuts, outcomes: { ...s.shortcuts.outcomes, [b.id]: null } } }) : undefined} />
                  ) : (
                    <button className="btn small" onClick={() => setCapture({ kind: 'outcome', id: b.id })}>+ key</button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <button className="btn small" onClick={() => window.confirm('Put every shortcut back to how it came?') && save({ ...s, shortcuts: { actions: {}, outcomes: {} } })}>
        Reset to defaults
      </button>
    </div>
  );
}
