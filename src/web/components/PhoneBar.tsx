import { useEffect, useState } from 'react';
import { fmtPhone } from '../api';
import { useApp } from '../App';
import { phone, usePhone, type LiveCall } from '../phone';

// The phone on the Calling screen when you call from the computer: what the call is doing with its ring and talk
// timer, Hang up, Mute, and which mic and speaker to use. The Dial key (or the lead's Call button) places the call.

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function said(c: LiveCall, now: number): string {
  const to = fmtPhone(c.to);
  if (c.direction === 'in') {
    if (c.state === 'answered') return `Talking with ${to} (they called) · ${clock(now - (c.answeredAt ?? now))}`;
    return `Ended · they called, talked ${clock((c.endedAt ?? now) - (c.answeredAt ?? now))}`;
  }
  if (c.state === 'connecting') return `Calling ${to}…`;
  if (c.state === 'ringing') return `Ringing ${to} · ${clock(now - c.startedAt)}`;
  if (c.state === 'answered') return `Talking with ${to} · ${clock(now - (c.answeredAt ?? now))}`;
  const rang = clock((c.answeredAt ?? c.endedAt ?? now) - c.startedAt);
  if (c.state === 'failed') return `Didn't go through: ${c.error ?? 'the call failed'}`;
  return c.answeredAt ? `Ended · rang ${rang}, talked ${clock((c.endedAt ?? now) - c.answeredAt)}` : `Ended · rang ${rang}, no answer`;
}

export function PhoneBar({ hangupKey, muteKey, practiceFrom, onNewNumber }: {
  hangupKey: string;
  muteKey: string;
  /** Your caller ID is burned: buy another (Twilio only). */
  onNewNumber?: () => void;
  /** The lead's number on screen: the practice phone can ring as if it called you back. */
  practiceFrom?: string | null;
}) {
  const p = usePhone();
  const [now, setNow] = useState(Date.now());
  const [audio, setAudio] = useState(false);
  const live = phone.live();
  useEffect(() => void phone.start(), []);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [live]);
  const named = p.inputs.some((d) => !/^Microphone \d+$/.test(d.label));

  return (
    <div className={`phone-bar${live ? ' live' : ''}`} role="region" aria-label="Phone">
      <div className="row">
        <b>{p.call ? said(p.call, now) : 'Phone ready'}</b>
        {p.provider === 'fake' && (
          <span className="badge" title="Save your Twilio keys in Settings → Calling to make real calls">Practice phone: Twilio isn't set up yet</span>
        )}
        {live && (
          <>
            <button className="btn danger small" onClick={() => phone.hangup()}>Hang up <kbd>{hangupKey}</kbd></button>
            <button className="btn small" onClick={() => phone.toggleMute()} aria-pressed={p.call?.muted}>
              {p.call?.muted ? 'Unmute' : 'Mute'} <kbd>{muteKey}</kbd>
            </button>
          </>
        )}
        {p.provider === 'fake' && !live && !p.incoming && practiceFrom && (
          <button className="btn small" onClick={() => phone.practiceRing(practiceFrom)} title="See what a callback looks like: this lead's number rings in">Practice a callback</button>
        )}
        {p.provider === 'twilio' && onNewNumber && (
          <button className="btn small" onClick={onNewNumber} title="Your caller ID is burned: buy another in the area code you want">New number</button>
        )}
        <button className="btn small" onClick={() => { setAudio(!audio); if (!audio) void phone.loadDevices(); }} aria-expanded={audio}>Mic and speaker</button>
      </div>
      {p.error && <div className="error">{p.error}</div>}
      {audio && (
        <div className="row">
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
      )}
    </div>
  );
}

/**
 * Someone calling one of your numbers, on any page: who it is (the lead with that number, if there is one), Answer
 * (which opens their lead on the Calling screen) and Decline.
 */
export function IncomingCall() {
  const { openLead, calling } = useApp();
  const p = usePhone();
  const computer = calling?.settings.dial_method === 'computer';
  // Ready to ring from the moment the app opens, whatever page you're on.
  useEffect(() => { if (computer) void phone.start(); }, [computer]);
  if (!p.incoming) return null;
  const answer = () => {
    const leadId = phone.answer();
    if (leadId) openLead(leadId);
  };
  return (
    <div className="incoming-call" role="alertdialog" aria-label="Incoming call">
      <b>{p.incoming.name ? `${p.incoming.name} is calling` : 'Incoming call'}</b> {fmtPhone(p.incoming.from) || p.incoming.from}
      {!p.incoming.leadId && <span className="muted"> · no lead has this number</span>}
      <button className="btn primary small" onClick={answer}>Answer</button>
      <button className="btn danger small" onClick={() => phone.decline()}>Decline</button>
    </div>
  );
}
