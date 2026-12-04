import { useEffect, useState } from 'react';
import { fmtPhone } from '../api';
import { useApp } from '../App';
import { keyLabel } from '../shortcuts';
import { phone, usePhone, type LiveCall, type PhoneSnapshot } from '../phone';
import { INCOMING_RING_SECONDS } from '../../shared/phone';

// The call bar: one thin bar under the tabs, on every page, with everything about calling from the computer. Dark
// while nothing is happening (the Call button for the lead on the Calling screen, mic and speaker), green while a call
// rings out, rings in or is on (who, their number, the time, Mute, Keypad, Hang up; Answer and Decline with a countdown
// for a callback), and red for a moment when a call ends, saying why. It's always the same height, so the page under
// it never moves when a call comes in.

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
  return `${c.byYou ? 'Hung up' : 'No answer'} · rang ${clock(end - c.startedAt)}`;
}

type Look = 'idle' | 'live' | 'ringing-in' | 'ended' | 'error';

function lookOf(p: PhoneSnapshot, now: number): Look {
  if (p.incoming) return 'ringing-in';
  if (phone.live()) return 'live';
  if (p.call?.endedAt && now - p.call.endedAt < ENDED_MS) return 'ended';
  if (p.error) return 'error';
  return 'idle';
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
  const { calling, openLead, keys } = useApp();
  const p = usePhone();
  const [now, setNow] = useState(Date.now());
  const [panel, setPanel] = useState<'none' | 'audio' | 'keypad'>('none');
  const computer = calling?.settings.dial_method === 'computer';
  const look = lookOf(p, now);
  const ticking = look !== 'idle' && look !== 'error';
  // Ready to ring from the moment the app opens, whatever page you're on.
  useEffect(() => { if (computer) void phone.start(); }, [computer]);
  useEffect(() => {
    if (!ticking && !p.call?.endedAt) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [ticking, p.call?.endedAt]);
  // The keypad goes with the call.
  useEffect(() => { if (look !== 'live' && panel === 'keypad') setPanel('none'); }, [look, panel]);
  if (!computer) return null;

  const k = (a: 'hangup' | 'mute') => keyLabel(keys.actions[a]?.[0] ?? '');
  const c = p.call;
  const answer = () => {
    const leadId = phone.answer();
    if (leadId) openLead(leadId);
  };
  const t = p.target;

  let body: React.ReactNode;
  if (look === 'ringing-in' && p.incoming) {
    const left = INCOMING_RING_SECONDS - Math.floor((now - p.incoming.since) / 1000);
    body = (
      <>
        <span className="what">{p.incoming.name ? 'Calling you:' : 'Incoming call:'}</span>
        <Who name={p.incoming.name} number={p.incoming.from} leadId={p.incoming.leadId} />
        {!p.incoming.leadId && <span className="muted">no lead has this number</span>}
        <span className={`countdown${left <= 5 ? ' late' : ''}`} role="timer">{left > 0 ? `Answer within ${left}s` : 'Missed'}</span>
        <span className="grow" />
        <button className="btn primary small" onClick={answer}>Answer</button>
        <button className="btn danger small" onClick={() => phone.decline()}>Decline</button>
      </>
    );
  } else if (look === 'live' && c) {
    const timer = c.state === 'answered' ? clock(now - (c.answeredAt ?? now)) : `${c.state === 'connecting' ? 'calling' : 'ringing'} ${clock(now - c.startedAt)}`;
    body = (
      <>
        <span className="what">{c.direction === 'in' ? 'They called:' : c.state === 'answered' ? 'On a call:' : 'Calling:'}</span>
        <Who name={c.name} number={c.to} leadId={c.leadId} />
        <span className="num">{timer}</span>
        {c.muted && <span className="badge">Muted</span>}
        <span className="grow" />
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
        <span className="what">{endedWords(c)}</span>
        {c.name && <span className="muted">{c.name}</span>}
        <span className="grow" />
      </>
    );
  } else {
    body = (
      <>
        {look === 'error' ? (
          <span className="what" role="alert">{p.error}</span>
        ) : (
          <span className="what">{p.provider === 'fake' ? 'Practice phone' : p.provider ? 'Phone ready' : 'Phone starting…'}</span>
        )}
        {p.provider === 'fake' && look === 'idle' && <span className="muted" title="Save your Twilio keys in Settings → Calling to make real calls">Twilio isn't set up yet</span>}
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
        {look !== 'ringing-in' && (
          <button className="btn small" onClick={() => { setPanel(panel === 'audio' ? 'none' : 'audio'); if (panel !== 'audio') void phone.loadDevices(); }} aria-expanded={panel === 'audio'}>
            Mic and speaker
          </button>
        )}
      </div>
      {panel === 'audio' && <AudioPanel p={p} />}
      {panel === 'keypad' && (
        <div className="call-bar-panel keypad" aria-label="Keypad">
          {KEYPAD.map((d) => <button key={d} className="btn" onClick={() => phone.digits(d)}>{d}</button>)}
        </div>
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

function PhoneIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z" />
    </svg>
  );
}
