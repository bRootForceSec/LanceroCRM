import { useCallback, useEffect, useState } from 'react';
import { api, fmtPhone } from '../api';
import { useApp } from '../App';
import { isAction, isTyping, keyLabel } from '../shortcuts';
import { phone, usePhone, type LiveCall, type PhoneSnapshot } from '../phone';
import { BlockButton, MissedPanel, useMissedCalls } from './CallsIn';
import { INCOMING_RING_SECONDS, LOW_BALANCE, legDone, type LegStatus, type RoomStatus, type TwilioBalance } from '../../shared/phone';

// The call bar: one thin bar under the tabs, on every page, with everything about calling from the computer. Dark
// while nothing is happening (the Call button for the lead on the Calling screen, mic and speaker), green while a call
// rings out, rings in or is on (who, their number, the time, Mute, Keypad, Hang up, and with 3-way calls on, Hold and
// Add a caller; Answer and Decline with a countdown
// for a callback), and red for a moment when a call ends, saying why.
// It's always the same height, so the page under it never moves
// when a call comes in. Missed calls and voicemails wait behind its "missed" button until you open or dismiss each one
// (CallsIn.tsx).

/** How long the bar stays red after a call ends. */
const ENDED_MS = 2500;
const KEYPAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** Why the call ended, in words. */
export function endedWords(c: LiveCall): string {
  const end = c.endedAt ?? Date.now();
  if (c.state === 'failed') return `Didn't go through: ${c.error ?? 'the call failed'}`;
  if (c.answeredAt) return `${c.byYou ? 'You hung up' : c.direction === 'in' ? 'Call ended' : 'They hung up'} · talked ${clock(end - c.answeredAt)}`;
  const rang = clock(end - c.startedAt);
  if (c.byYou) return `Hung up · rang ${rang}`;
  if (c.cause === 'busy') return `Busy · rang ${rang}`;
  if (c.cause === 'failed') return "Didn't go through: Twilio couldn't reach that number";
  return `No answer · rang ${rang}`;
}

/** Someone in a 3-way call, in words. */
const legWords = (s: LegStatus, hold: boolean) =>
  hold && s === 'in-progress' ? 'on hold' : s === 'in-progress' ? 'on the call' : s === 'ringing' ? 'ringing' : s === 'queued' || s === 'initiated' ? 'calling' : s === 'busy' ? 'busy' : s === 'no-answer' ? 'no answer' : s === 'failed' ? "didn't go through" : 'hung up';

type Look = 'idle' | 'live' | 'ringing-in' | 'ended' | 'error';

function lookOf(p: PhoneSnapshot, now: number): Look {
  if (p.incoming) return 'ringing-in';
  if (phone.live()) return 'live';
  if (p.call?.endedAt && now - p.call.endedAt < ENDED_MS) return 'ended';
  if (p.error) return 'error';
  return 'idle';
}

/** One of your numbers on the call bar: its label from the Numbers page, and the number. */
function YourNumber({ e164, title }: { e164: string; title: string }) {
  const { meta } = useApp();
  const mine = meta?.numbers.find((n) => n.e164 === e164);
  return <span className="from-id" title={title}>{mine?.label ? `${mine.label} — ` : ''}{fmtPhone(e164)}</span>;
}

export function CallArrow() {
  return <svg className="call-arrow" viewBox="0 0 28 12" width="28" height="12" aria-label="to"><path d="M1 6h22M18 1.5 25 6l-7 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

/** How often the call bar reads your Twilio credit again while it's open (and after each call). */
const BALANCE_EVERY_MS = 10 * 60_000;

/** Your Twilio credit left, read again every 10 minutes and after each call (the bar shows it again when the call ends); a click reads it now. */
function Credit() {
  const [bal, setBal] = useState<TwilioBalance | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setBal(await api.get<TwilioBalance | null>('/phone/balance'));
      setFailed(null);
    } catch (e) {
      setFailed((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), BALANCE_EVERY_MS);
    return () => clearInterval(t);
  }, [load]);
  if (!bal && !failed) return null;
  const amount = bal ? new Intl.NumberFormat('en-US', { style: 'currency', currency: bal.currency }).format(bal.balance) : '?';
  const low = !!bal && bal.balance < LOW_BALANCE;
  return (
    <button
      type="button"
      className={`link credit${low ? ' low' : ''}`}
      onClick={() => void load()}
      title={failed ? `Couldn't read your Twilio credit: ${failed}. Click to try again.` : `Twilio credit left${low ? ': top up on twilio.com before calls stop' : ''}. Click to check again.`}
    >
      Credit {amount}
    </button>
  );
}

function Who({ name, number, leadId }: { name: string | null; number: string; leadId: string | null }) {
  const { openLead } = useApp();
  return (
    <>
      {name && leadId ? <button type="button" className="link" onClick={() => openLead(leadId)} title="Open their lead">{name}</button> : <b>{name ?? 'Unknown caller'}</b>}
      <span className="num">{fmtPhone(number) || number}</span>
    </>
  );
}

export function CallBar() {
  const { calling, openLead, keys, toast } = useApp();
  const p = usePhone();
  const [now, setNow] = useState(Date.now());
  const [panel, setPanel] = useState<'none' | 'audio' | 'keypad' | 'three' | 'missed'>('none');
  const computer = calling?.settings.dial_method === 'computer';
  const { missed, dismiss } = useMissedCalls(computer);
  const look = lookOf(p, now);
  const ticking = look !== 'idle' && look !== 'error';
  // Ready to ring from the moment the app opens, whatever page you're on.
  useEffect(() => { if (computer) void phone.start(); }, [computer]);
  useEffect(() => {
    if (!ticking && !p.call?.endedAt) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [ticking, p.call?.endedAt]);
  // The keypad and 3-way panel go with the call.
  useEffect(() => { if (look !== 'live' && (panel === 'keypad' || panel === 'three')) setPanel('none'); }, [look, panel]);
  // The missed list closes with its last call: its button (the only way to close it) goes then.
  useEffect(() => { if (panel === 'missed' && !missed.length) setPanel('none'); }, [panel, missed.length]);
  // While a call rings in, C answers and H declines, on any page (ahead of the Calling screen's C, which would dial).
  const ringingIn = !!p.incoming;
  useEffect(() => {
    if (!ringingIn) return;
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      const dial = isAction(keys, 'dial', e);
      if (!dial && !isAction(keys, 'hangup', e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!dial) return phone.decline();
      const leadId = phone.answer();
      if (leadId) openLead(leadId);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [ringingIn, keys, openLead]);
  if (!computer) return null;

  const k = (a: 'hangup' | 'mute' | 'dial') => keyLabel(keys.actions[a]?.[0] ?? '');
  const c = p.call;
  const answer = () => {
    const leadId = phone.answer();
    if (leadId) openLead(leadId);
  };
  const t = p.target;
  const act = (f: () => Promise<void>) => f().catch((e: Error) => toast(e.message, 'error'));

  let body: React.ReactNode;
  if (look === 'ringing-in' && p.incoming) {
    const left = INCOMING_RING_SECONDS - Math.floor((now - p.incoming.since) / 1000);
    body = (
      <>
        <span className="what">{p.incoming.name ? 'Calling you:' : 'Incoming call:'}</span>
        <Who name={p.incoming.name} number={p.incoming.from} leadId={p.incoming.leadId} />
        {p.incoming.to && <><CallArrow /><YourNumber e164={p.incoming.to} title="The number of yours they called" /></>}
        {!p.incoming.leadId && <span className="muted">no lead has this number</span>}
        <span className={`countdown${left <= 5 ? ' late' : ''}`} role="timer">{left > 0 ? `Answer within ${left}s` : 'Missed'}</span>
        <span className="grow" />
        <button className="btn good small" onClick={answer}>Answer <kbd>{k('dial')}</kbd></button>
        <button className="btn danger small" onClick={() => phone.decline()}>Decline <kbd>{k('hangup')}</kbd></button>
        <BlockButton e164={p.incoming.from} />
      </>
    );
  } else if (look === 'live' && c) {
    const timer = c.state === 'answered' ? clock(now - (c.answeredAt ?? now)) : `${c.state === 'connecting' ? 'calling' : 'ringing'} ${clock(now - c.startedAt)}`;
    const lead = c.room?.lead;
    const more = c.room?.others.filter((o) => !legDone(o.status)).length ?? 0;
    const threeWay = c.state === 'answered' && phone.threeWay();
    body = (
      <>
        <span className="what">{c.direction === 'in' ? 'They called:' : c.state === 'answered' ? 'On a call:' : 'Calling:'}</span>
        {/* Your number and theirs, the arrow pointing the way the call goes. */}
        {c.direction === 'out' && c.from && <><YourNumber e164={c.from} title="The number you're calling from" /><CallArrow /></>}
        <Who name={c.name} number={c.to} leadId={c.leadId} />
        {c.direction === 'in' && c.from && <><CallArrow /><YourNumber e164={c.from} title="The number of yours they called" /></>}
        <span className="num">{timer}</span>
        {c.muted && <span className="badge">Muted</span>}
        {lead?.hold && <span className="badge">Lead on hold</span>}
        {more > 0 && <span className="badge">3-way · {more} more</span>}
        {p.error && <span className="warn" title={p.error}>⚠ {p.error}</span>}
        <span className="grow" />
        {threeWay && lead && (
          <button className="btn small" onClick={() => void act(() => phone.hold(lead.sid, !lead.hold))} aria-pressed={lead.hold}>{lead.hold ? 'Take the lead off hold' : 'Hold the lead'}</button>
        )}
        {threeWay && (
          <button className="btn small" onClick={() => setPanel(panel === 'three' ? 'none' : 'three')} aria-expanded={panel === 'three'}>Add a caller</button>
        )}
        {c.state === 'answered' && (
          <>
            <button className="btn small" onClick={() => phone.toggleMute()} aria-pressed={c.muted}>{c.muted ? 'Unmute' : 'Mute'} <kbd>{k('mute')}</kbd></button>
            <button className="btn small" onClick={() => setPanel(panel === 'keypad' ? 'none' : 'keypad')} aria-expanded={panel === 'keypad'}>Keypad</button>
          </>
        )}
        <button className="btn danger small" onClick={() => phone.hangup()}>Hang up <kbd>{k('hangup')}</kbd></button>
      </>
    );
  } else if (look === 'ended' && c) {
    body = (
      <>
        <span className="what" title={endedWords(c)}>{endedWords(c)}</span>
        {c.name && <span className="muted">{c.name}</span>}
        <span className="grow" />
      </>
    );
  } else {
    body = (
      <>
        {look === 'error' ? (
          <span className="what" role="alert" title={`${p.error} (all of it is in the notifications bell)`}>{p.error}</span>
        ) : (
          <span className="what">{p.provider === 'fake' ? 'Practice phone' : p.provider ? 'Phone ready' : 'Phone starting…'}</span>
        )}
        {p.provider === 'fake' && look === 'idle' && <span className="muted" title="Save your Twilio keys in Settings → Calling to make real calls">Twilio isn't set up yet</span>}
        {p.provider === 'twilio' && <Credit />}
        <span className="grow" />
        {look === 'error' && <button className="btn small" onClick={() => phone.clearError()}>Close</button>}
        {t && (
          <button className="btn primary small call-btn" onClick={() => t.call()} title={`Call ${fmtPhone(t.number)}`}>
            <PhoneIcon /> Call {t.name ?? fmtPhone(t.number)}
          </button>
        )}
        {p.provider === 'fake' && t && (
          <button className="btn small" onClick={() => phone.practiceRing(t.number)} title="See what a callback looks like: this lead's number rings in">Practice a callback</button>
        )}
        {p.provider === 'twilio' && t?.newNumber && (
          <button className="btn small" onClick={t.newNumber} title="Your caller ID is burned: buy another in the area code you want">New number</button>
        )}
      </>
    );
  }

  return (
    <div className={`call-bar ${look}`} role="region" aria-label="Phone">
      <div className="call-bar-row">
        {body}
        {look !== 'ringing-in' && missed.length > 0 && (
          <button className="btn small missed-btn" onClick={() => setPanel(panel === 'missed' ? 'none' : 'missed')} aria-expanded={panel === 'missed'} title="Missed calls and voicemails">
            {missed.length} missed{missed.some((m) => m.result === 'voicemail') ? ` · ${missed.filter((m) => m.result === 'voicemail').length} voicemail` : ''}
          </button>
        )}
        {look !== 'ringing-in' && (
          <button className="btn small" onClick={() => { setPanel(panel === 'audio' ? 'none' : 'audio'); if (panel !== 'audio') void phone.loadDevices(); }} aria-expanded={panel === 'audio'}>
            Mic and speaker
          </button>
        )}
        {look !== 'ringing-in' && (
          <button className="btn small" onClick={() => void act(() => phone.reset())} title="Stuck? Ends any call still showing, even one that won't hang up, and signs the phone in to Twilio again">
            ↻ Restart phone
          </button>
        )}
      </div>
      {panel === 'audio' && <AudioPanel p={p} />}
      {panel === 'missed' && <MissedPanel missed={missed} dismiss={dismiss} close={() => setPanel('none')} />}
      {panel === 'three' && c?.room && <ThreeWayPanel room={c.room} act={act} />}
      {panel === 'keypad' && (
        <div className="call-bar-panel keypad" aria-label="Keypad">
          {KEYPAD.map((d) => <button key={d} className="btn" onClick={() => phone.digits(d)}>{d}</button>)}
        </div>
      )}
    </div>
  );
}

/** 3-way: call someone in, and who's on: hold or take off hold, hang up on them. */
function ThreeWayPanel({ room, act }: { room: RoomStatus; act: (f: () => Promise<void>) => void }) {
  const [number, setNumber] = useState('');
  const add = () => act(async () => { await phone.addCaller(number); setNumber(''); });
  return (
    <div className="call-bar-panel three-way" aria-label="3-way call">
      <form className="row" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input aria-label="Number to add" placeholder="(317) 555-0100" value={number} autoFocus onChange={(e) => setNumber(e.target.value)} />
        <button className="btn primary small" type="submit" disabled={!number.trim()}>Call them in</button>
      </form>
      <span className="help">They're called from the same caller ID and join you and the lead. Hold the lead first to talk to them alone.</span>
      {room.others.length > 0 && (
        <ul>
          {room.others.map((o) => (
            <li key={o.sid}>
              <span className="num">{fmtPhone(o.to) || o.to}</span> <span className="muted">{legWords(o.status, o.hold)}</span>
              {!legDone(o.status) && (
                <>
                  {o.status === 'in-progress' && <button className="btn small" onClick={() => act(() => phone.hold(o.sid, !o.hold))}>{o.hold ? 'Take off hold' : 'Hold'}</button>}
                  <button className="btn danger small" onClick={() => act(() => phone.drop(o.sid))}>Hang up on them</button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AudioPanel({ p }: { p: PhoneSnapshot }) {
  const named = p.inputs.some((d) => !/^Microphone \d+$/.test(d.label));
  return (
    <div className="call-bar-panel row">
      <label className="field">
        <span>Microphone</span>
        <select value={p.input} onChange={(e) => void phone.setInput(e.target.value)}>
          <option value="">Computer's default</option>
          {p.inputs.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
        </select>
      </label>
      {p.outputPickable ? (
        <label className="field">
          <span>Speaker</span>
          <select value={p.output} onChange={(e) => void phone.setOutput(e.target.value)}>
            <option value="">Computer's default</option>
            {p.outputs.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
        </label>
      ) : (
        <span className="help">This browser can't pick the speaker: it uses the computer's default.</span>
      )}
      {!named && <button className="btn small" onClick={() => void phone.allowMic()}>Allow the microphone</button>}
    </div>
  );
}

export function PhoneIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z" />
    </svg>
  );
}
