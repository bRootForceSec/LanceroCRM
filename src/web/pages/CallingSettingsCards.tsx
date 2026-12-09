import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useApp } from '../App';
import { chime } from '../components/CallbackAlerts';
import {
  buildKeyMap, conflicts, keyLabel, normKey, RESERVED, type CallingSettingsResponse,
} from '../shortcuts';
import { type CallingSettings, type ShortcutAction } from '../../shared/callingSettings';
import { parsePlan, SUGGESTED_FOLLOW_UPS } from '../../shared/followUps';
import { savesInstantly } from '../../shared/outcomes';
import { APPT_RESULT_LABEL } from '../../shared/appointments';
import { useCustomFields } from '../customFields';
import { bestTimeWords, hourWords } from '../../shared/bestTime';
import { placeholdersIn, STARTER_TEXTS, TEXT_FIELDS, TEXT_MAX, type TextTemplate } from '../../shared/texts';

// Settings for the Calling screen: retry gap, dialing, timer, goals, alerts, shortcuts, scripts and texts.

/** Counts saves, so an answer that comes back after a newer save started doesn't put the older settings back. */
let saveSeq = 0;

function useSave() {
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
function PlanField({ value, onSave }: { value: string[]; onSave: (steps: string[]) => void }) {
  const { toast } = useApp();
  const [v, setV] = useState(value.join(', '));
  useEffect(() => setV(value.join(', ')), [value]);
  const commit = () => {
    const steps = parsePlan(v);
    if (!steps) {
      toast('Write each step like 15m, 2h, 3d or 1d@09:00, separated by commas', 'error');
      return setV(value.join(', '));
    }
    if (steps.join() !== value.join()) onSave(steps);
  };
  return <input value={v} placeholder="none: due right away" onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} style={{ width: 200 }} />;
}

export function CallingCard() {
  const { calling, meta, toast, keys } = useApp();
  const save = useSave();
  const [devices, setDevices] = useState<{ ok: boolean; error?: string; devices: { id: string; name: string; reachable: boolean }[] } | null>(null);
  const [perm, setPerm] = useState(typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  const s = calling?.settings;
  useEffect(() => {
    if (s?.dial_method === 'kdeconnect') api.get<typeof devices>('/dial/devices').then(setDevices).catch((e: Error) => setDevices({ ok: false, error: e.message, devices: [] }));
  }, [s?.dial_method]);
  if (!s) return null;
  const set = (patch: Partial<CallingSettings>) => save({ ...s, ...patch });

  const testDial = async () => {
    const n = window.prompt('Send which number to your phone? (10 digits)');
    const d = n?.replace(/\D/g, '');
    if (!d || d.length !== 10) return;
    try {
      await api.post('/dial', { to_e164: `+1${d}` });
      toast('Sent. Your phone should open the dialer.');
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  return (
    <div className="card">
      <h2>Calling</h2>
      <div className="settings-grid">
        <label>Dial button (<kbd>{keyLabel(calling.settings.shortcuts.actions.dial?.[0] ?? 'c')}</kbd>)</label>
        <span className="choices">
          {([
            ['copy', 'Copy the number', 'Paste it into Sideline or your dialer.'],
            ['qr', 'Show a QR code', 'Scan it with your phone camera to call. Works on Android and iPhone.'],
            ['kdeconnect', 'Send to my phone with KDE Connect', 'Your phone opens its dialer with the number filled in. Needs KDE Connect on this computer and the phone.'],
            ['computer', 'Call from this computer', 'Calls go out through Twilio with your headset, and ring and talk time fill in by themselves. Set up Twilio below; until then a practice phone stands in.'],
          ] as const).map(([v, label, help]) => (
            <label key={v} className="choice">
              <input type="radio" name="dial_method" checked={s.dial_method === v} onChange={() => set({ dial_method: v })} />
              <span><b>{label}</b><br /><span className="help">{help}</span></span>
            </label>
          ))}
        </span>

        {s.dial_method === 'kdeconnect' && (
          <>
            <label>Phone</label>
            <span>
              {!devices ? 'Looking for phones…' : !devices.ok ? (
                <span className="error">{devices.error} On Fedora: <code>sudo dnf install kdeconnectd</code>, then pair the phone in the KDE Connect app.</span>
              ) : devices.devices.length === 0 ? (
                <span className="warn">No paired phones. Pair your phone in the KDE Connect app first.</span>
              ) : (
                <select value={s.kdeconnect_device ?? ''} onChange={(e) => set({ kdeconnect_device: e.target.value || null })}>
                  <option value="">Choose your phone…</option>
                  {devices.devices.map((d) => <option key={d.id} value={d.id}>{d.name}{d.reachable ? '' : ' (not connected now)'}</option>)}
                </select>
              )}{' '}
              <button className="btn small" onClick={() => api.get<typeof devices>('/dial/devices').then(setDevices)}>Look again</button>{' '}
              {s.kdeconnect_device && <button className="btn small" onClick={testDial}>Test</button>}
              <br />
              <label className="choice-inline"><input type="checkbox" checked={s.auto_send_next} onChange={(e) => set({ auto_send_next: e.target.checked })} /> send the next lead's number to my phone as soon as I save or skip</label>
            </span>
          </>
        )}

        {s.dial_method === 'computer' && (
          <>
            <label>Auto-dialer</label>
            <span>
              <span className="row" style={{ gap: 6 }}>
                After I save or skip, call the next lead in
                <NumberField value={s.auto_dial_seconds} width={60} onSave={(n) => set({ auto_dial_seconds: Math.min(60, n ?? 0) })} />
                seconds
              </span>
              <span className="help">
                It's off each time the app opens: press Begin autodialer on the Calling screen (key {keyLabel(keys.actions.pause_dial?.[0] ?? '')}) to start it.
                The call bar counts down with Call now and Stop. A call coming in turns it off. Never-dial leads and leads outside your calling hours wait
                for you. 0 turns it off and hides the button.
              </span>
            </span>
          </>
        )}

        <label>Saving</label>
        <span>
          <label className="choice-inline"><input type="checkbox" checked={s.instant_save} onChange={(e) => set({ instant_save: e.target.checked })} /> some outcomes save as soon as I press the key (no Enter). Undo still works.</label>
          {s.instant_save && (
            <span className="row" style={{ marginTop: 4 }}>
              {(meta?.outcome_codes ?? []).filter((o) => !o.requires_callback_time && o.offered).map((o) => (
                <label key={o.code} className="choice-inline">
                  <input type="checkbox" checked={savesInstantly(o, s.instant_outcomes)}
                    onChange={(e) => set({ instant_outcomes: { ...s.instant_outcomes, [o.code]: e.target.checked } })} /> {o.label}
                </label>
              ))}
            </span>
          )}
          {s.instant_save && <span className="help">Ticked outcomes save without Enter. Talk minutes come from the timer. Callbacks always wait for their day.</span>}
        </span>

        <label>Missed appointments</label>
        <span>
          <label className="choice-inline"><input type="checkbox" checked={s.missed_appts_first} onChange={(e) => set({ missed_appts_first: e.target.checked })} /> put a lead a no-show, appt picked up or presentation sent back at the top of the call list when I add it</label>
        </span>

        <label>Best time to call</label>
        <span>
          <span className="row" style={{ gap: 6 }}>
            Call leads from
            <select aria-label="Calling hours start" value={s.best_time.from_hour} onChange={(e) => set({ best_time: { ...s.best_time, from_hour: Number(e.target.value) } })}>
              {HOURS.filter((h) => h < 24 && h < s.best_time.to_hour).map((h) => <option key={h} value={h}>{hourWords(h)}</option>)}
            </select>
            until
            <select aria-label="Calling hours end" value={s.best_time.to_hour} onChange={(e) => set({ best_time: { ...s.best_time, to_hour: Number(e.target.value) } })}>
              {HOURS.filter((h) => h > s.best_time.from_hour).map((h) => <option key={h} value={h}>{hourWords(h)}</option>)}
            </select>
            their time; trust my own pickup rate at an hour once I have
            <input type="number" aria-label="Calls an hour needs" min={1} max={1000} value={s.best_time.min_calls} style={{ width: 70 }}
              onChange={(e) => Number(e.target.value) >= 1 && set({ best_time: { ...s.best_time, min_calls: Math.round(Number(e.target.value)) } })} />
            calls there
          </span>
          <span className="help">{bestTimeWords(s.best_time)} The Best time tab in Analytics shows the rates it reads.</span>
        </span>

        <label>Follow-ups</label>
        <span>
          {(['no_show', 'sat_no_sale', 'prezi'] as const).map((r) => (
            <span key={r} className="row">
              <span style={{ width: 110 }}>{APPT_RESULT_LABEL[r]}</span>
              <PlanField value={s.follow_ups[r]} onSave={(steps) => set({ follow_ups: { ...s.follow_ups, [r]: steps } })} />
              {!s.follow_ups[r].length && (
                <button className="btn small" onClick={() => set({ follow_ups: { ...s.follow_ups, [r]: SUGGESTED_FOLLOW_UPS[r] } })}>Use {SUGGESTED_FOLLOW_UPS[r].join(', ')}</button>
              )}
            </span>
          ))}
          <span className="help">
            When to try again after that result: each step is a callback, timed from the result and then from each try nobody answered.
            15m, 2h and 3d are minutes, hours and days later; 1d@09:00 is the next day at 9 AM. When someone answers, or the steps run out,
            the usual retry takes over. With no steps, the lead is due right away.
          </span>
        </span>

        <label>Call timer</label>
        <span>
          <label className="choice-inline"><input type="checkbox" checked={s.use_timer} onChange={(e) => set({ use_timer: e.target.checked })} /> start when I dial, and fill talk minutes when someone picks up</label>
        </span>

        <label>Daily goals</label>
        <span className="row">
          <span>Dials <NumberField value={s.goals.dials} allowBlank onSave={(n) => set({ goals: { ...s.goals, dials: n } })} /></span>
          <span>Pickups <NumberField value={s.goals.contacts} allowBlank onSave={(n) => set({ goals: { ...s.goals, contacts: n } })} /></span>
          <span>Appts set <NumberField value={s.goals.appointments} allowBlank onSave={(n) => set({ goals: { ...s.goals, appointments: n } })} /></span>
          <span className="help">Shown in the top bar. Leave blank for none.</span>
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

const HOURS = Array.from({ length: 25 }, (_, h) => h);

/** One text: its name and words, saved when you leave the box. */
function TextTemplateRow({ t, n, known, onSave, onMove, onRemove, first, last }: {
  t: TextTemplate; n: number; known: Set<string>; onSave: (t: TextTemplate) => void; onMove: (by: -1 | 1) => void; onRemove: () => void; first: boolean; last: boolean;
}) {
  const [name, setName] = useState(t.name);
  const [body, setBody] = useState(t.body);
  useEffect(() => { setName(t.name); setBody(t.body); }, [t]);
  const commit = () => {
    if (!name.trim()) return setName(t.name);
    if (name.trim() !== t.name || body !== t.body) onSave({ ...t, name: name.trim(), body });
  };
  const unknown = placeholdersIn(body).filter((p) => !known.has(p.toLowerCase()));
  return (
    <div className="text-template">
      <span className="row" style={{ gap: 6 }}>
        {n <= 9 ? <kbd title={`Key ${n} in the text picker`}>{n}</kbd> : <span className="muted small">no key</span>}
        <input aria-label="Text name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} onBlur={commit} style={{ flex: 1 }} />
        <button type="button" className="btn small" aria-label="Move up" disabled={first} onClick={() => onMove(-1)}>↑</button>
        <button type="button" className="btn small" aria-label="Move down" disabled={last} onClick={() => onMove(1)}>↓</button>
        <button type="button" className="btn small" aria-label={`Remove ${t.name}`} onClick={onRemove}>✕</button>
      </span>
      <textarea aria-label={`${t.name} text`} rows={Math.max(3, Math.min(25, body.split('\n').length + 1))} maxLength={TEXT_MAX} value={body} onChange={(e) => setBody(e.target.value)} onBlur={commit} />
      <span className="help">
        {body.length} of {TEXT_MAX} characters{body.length > 160 ? ' (over 160, so it may go as more than one text)' : ''}.
        {unknown.length > 0 && <span className="warn"> Not a field: {unknown.map((u) => `[[${u}]]`).join(', ')}. It fills in only for leads whose sheet has a column by that name.</span>}
      </span>
    </div>
  );
}

/** Your texts (Calling screen, T then 1-9), with [[field]] filled in from the lead, and your name for [[my_name]]. */
export function TextsCard() {
  const { calling, keys } = useApp();
  const save = useSave();
  const { fields } = useCustomFields();
  const [agent, setAgent] = useState(calling?.settings.scripts.agent_name ?? '');
  useEffect(() => setAgent(calling?.settings.scripts.agent_name ?? ''), [calling?.settings.scripts.agent_name]);
  const s = calling?.settings;
  if (!s) return null;
  const texts = s.texts;
  const put = (next: TextTemplate[]) => void save({ ...s, texts: next });
  const known = new Set([...TEXT_FIELDS.map((f) => f.id as string), ...fields.map((f) => f.label.toLowerCase())]);
  const move = (i: number, by: -1 | 1) => {
    const next = [...texts];
    [next[i], next[i + by]] = [next[i + by]!, next[i]!];
    put(next);
  };
  const add = () => {
    let name = 'New text';
    for (let n = 2; texts.some((t) => t.name.toLowerCase() === name.toLowerCase()); n++) name = `New text ${n}`;
    put([...texts, { id: crypto.randomUUID(), name, body: 'Hi [[first_name]], it\'s [[my_name]]. ' }]);
  };
  return (
    <div className="card">
      <h3>Texts</h3>
      <p className="help">
        On the Calling screen press <kbd>{keyLabel(keys.actions.text?.[0] ?? '')}</kbd>, then a number, and the text shows as a QR code with the lead's details filled in. Point your
        phone's camera (or Google Lens) at it, tap Copy, and paste it into Sideline. It's copied on this computer too, so with KDE Connect's
        clipboard sync it's already on your phone. Press Enter once it's sent, and it's noted on the lead and counted in Reports.
        Leads with a never-dial tag, or who asked not to be called, can't be texted.
      </p>
      <label className="field">
        <span>Your name, for [[my_name]]</span>
        <input value={agent} maxLength={100} placeholder="like Alistair" onChange={(e) => setAgent(e.target.value)}
          onBlur={() => agent.trim() !== s.scripts.agent_name && void save({ ...s, scripts: { ...s.scripts, agent_name: agent.trim() } })} style={{ width: 220 }} />
      </label>
      <div style={{ display: 'grid', gap: 8, margin: '8px 0' }}>
        {texts.map((t, i) => (
          <TextTemplateRow key={t.id} t={t} n={i + 1} known={known} first={i === 0} last={i === texts.length - 1}
            onSave={(x) => put(texts.map((y) => (y.id === x.id ? x : y)))} onMove={(by) => move(i, by)}
            onRemove={() => window.confirm(`Remove the text "${t.name}"? Texts already sent stay in each lead's history.`) && put(texts.filter((y) => y.id !== t.id))} />
        ))}
      </div>
      <span className="row" style={{ gap: 6 }}>
        {texts.length < 30 && <button type="button" className="btn small" onClick={add}>Add a text</button>}
        {texts.length === 0 && <button type="button" className="btn small" onClick={() => put(STARTER_TEXTS)}>Put back the starter texts</button>}
      </span>
      <p className="help">
        Fill in with double brackets: {TEXT_FIELDS.map((f) => <span key={f.id} title={f.label}><code>[[{f.id}]]</code> </span>)}
        {fields.length > 0 && <>and your fields by name, like <code>[[{fields[0]!.label}]]</code>. </>}
        Any other column from the lead's sheet works by its name too. One the lead has nothing for is left blank, and the picker warns you.
      </p>
    </div>
  );
}
