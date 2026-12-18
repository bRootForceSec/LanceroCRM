import { useCallback, useEffect, useRef, useState } from 'react';
import { notify } from '../notifications';
import { api, fmtDateTime, fmtDuration, fmtPhone } from '../api';
import { useApp } from '../App';
import { chime } from './CallbackAlerts';
import { useTranscript, writeOut } from '../transcribe';
import { phone } from '../phone';
import { CALL_IN_LABEL, type CallIn, type CallRecording } from '../../shared/phone';

// Calls to your numbers (domain/callsIn.ts): answered, missed, and voicemails, which play here. They show on the
// lead's calls, on Call history, and in the call bar as "missed" until you open or dismiss each one. Each voicemail is
// written out by the AI on this computer (transcribe.ts) as soon as the app sees it, and the text kept with it.

/** A voicemail: play it, and read it once it's written out. */
export function Voicemail({ c }: { c: CallIn }) {
  const t = useTranscript(c.id, c.transcript, c.result === 'voicemail');
  if (c.result !== 'voicemail') return null;
  return (
    <div className="voicemail">
      <audio controls preload="none" src={`/api/phone/calls-in/${c.id}/audio`} aria-label="Play the voicemail" />
      {t.state === 'done' ? <q className="transcript">{t.text}</q>
        : t.state === 'failed' ? (
          <span className="warn">
            Couldn't write it out: {t.error} <button className="btn small" onClick={() => writeOut(c.id, true)}>Try again</button>
          </span>
        )
        : t.state === 'loading' ? <span className="muted">Getting the AI ready on this computer (once only, about 75 MB): {t.percent}%</span>
        : t.state === 'idle' ? null
        : <span className="muted">Writing it out on this computer…</span>}
    </div>
  );
}

/**
 * A recorded call's player. The browser's recording has no length written in it, so the player showed no time and
 * couldn't seek: jumping to the end once makes it work the length out. And it's recorded you on the left, the lead
 * on the right, for the AI: played as is, each of you was in one ear only, so both sides are mixed into both ears.
 */
function CallAudio({ src }: { src: string }) {
  const ref = useRef<HTMLAudioElement>(null);
  const mixed = useRef(false);
  useEffect(() => {
    const a = ref.current!;
    const findLength = () => {
      if (a.duration !== Infinity) return;
      a.addEventListener('timeupdate', () => { a.currentTime = 0; }, { once: true });
      a.currentTime = 1e101;
    };
    const mix = () => {
      if (mixed.current) return;
      mixed.current = true;
      const ctx = new AudioContext();
      const mono = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
      ctx.createMediaElementSource(a).connect(mono).connect(ctx.destination);
    };
    a.addEventListener('loadedmetadata', findLength);
    a.addEventListener('play', mix);
    return () => { a.removeEventListener('loadedmetadata', findLength); a.removeEventListener('play', mix); };
  }, []);
  return <audio ref={ref} controls preload="metadata" src={src} aria-label="Play the call" />;
}

/** A call recorded on this computer (Settings → Calling, "Record calls"): play it, and read who said what. */
export function RecordedCall({ r }: { r: CallRecording }) {
  const t = useTranscript(r.dial_id, r.transcript, true, 'call');
  return (
    <div className="voicemail recorded-call">
      <CallAudio src={`/api/phone/dials/${r.dial_id}/recording`} />
      {r.seconds != null && <span className="muted"> {fmtDuration(r.seconds)} recorded</span>}
      {t.state === 'done' ? (
        <details>
          <summary>What was said</summary>
          <div className="transcript">{t.text}</div>
        </details>
      )
        : t.state === 'failed' ? (
          <span className="warn">
            Couldn't write it out: {t.error} <button className="btn small" onClick={() => writeOut(r.dial_id, true, 'call')}>Try again</button>
          </span>
        )
        : t.state === 'loading' ? <span className="muted">Getting the AI ready on this computer (once only, about 75 MB): {t.percent}%</span>
        : t.state === 'idle' ? null
        : <span className="muted">Writing it out on this computer…</span>}
    </div>
  );
}

/** What happened on a call in, in a few words. */
export function callInWords(c: CallIn): string {
  if (c.result === 'answered') return `Called you · answered${c.talk_seconds ? ` · talked ${fmtDuration(c.talk_seconds)}` : ''}`;
  if (c.result === 'voicemail') return `Called you · missed · voicemail${c.voicemail_seconds ? ` ${fmtDuration(c.voicemail_seconds)}` : ''}`;
  return 'Called you · missed, no voicemail';
}

/** Asks, then blocks numbers: their calls are hung up on before they ring here, and send no alerts. Says how to undo it. */
export async function blockNumbers(e164s: string[], who: string | null, toast: (m: string, kind?: 'error') => void): Promise<boolean> {
  const nums = e164s.map(fmtPhone).join(', ');
  if (!e164s.length) return false;
  if (!window.confirm(`Block ${who ? `${who} (${nums})` : nums}?\n\nTheir calls will be hung up on before they ring, with no voicemail.\n\nTo unblock: Settings → Calling → Blocked numbers → Unblock.`)) return false;
  try {
    for (const e of e164s) await phone.block(e);
    toast(`${nums} blocked. Unblock in Settings → Calling.`);
    return true;
  } catch (e) {
    toast(`Couldn't block it: ${(e as Error).message}`, 'error');
    return false;
  }
}

/** The block button: a red ⊘. Blocks one caller, or every number of a lead. */
export function BlockButton({ e164, e164s, who = null, done, hotkey }: { e164?: string; e164s?: string[]; who?: string | null; done?: () => void; hotkey?: string }) {
  const { toast } = useApp();
  const nums = e164s ?? (e164 ? [e164] : []);
  const title = `Block ${who ?? nums.map(fmtPhone).join(', ')}: their calls are hung up on before they ring${hotkey ? ` (${hotkey})` : ''}`;
  return (
    <button type="button" className="block-btn" onClick={() => void blockNumbers(nums, who, toast).then((ok) => ok && done?.())} title={title} aria-label={title}>
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="2" /><path d="M3.4 12.6 12.6 3.4" stroke="currentColor" strokeWidth="2" /></svg>
      {hotkey && <kbd>{hotkey}</kbd>}
    </button>
  );
}

/** One call in, as a line in a lead's calls or Call history. */
export function CallInLine({ c, showWho = false }: { c: CallIn; showWho?: boolean }) {
  const { openLead } = useApp();
  return (
    <>
      <div className="when">
        {fmtDateTime(c.started_at)} <span className={c.result === 'answered' ? 'muted' : 'warn'}>{callInWords(c)}</span>
      </div>
      <div className="meta">
        {showWho && (c.lead_id ? <><button type="button" className="link" onClick={() => openLead(c.lead_id!)}>{c.lead_name || '(no name)'}</button> · </> : <>No lead has this number · </>)}
        from {fmtPhone(c.from_e164)}{c.to_e164 && <> · to {c.to_label ? `${c.to_label} ` : ''}{fmtPhone(c.to_e164)}</>}
        {' '}{c.blocked ? <span className="badge">blocked</span> : <BlockButton e164={c.from_e164} />}
      </div>
      <Voicemail c={c} />
    </>
  );
}

/**
 * Missed calls and voicemails you haven't opened or dismissed, checked every minute. A new one chimes and shows a
 * desktop notification (Settings → Calling alerts); clicking it opens the lead on the Calling screen.
 */
export function useMissedCalls(on: boolean) {
  const { calling, openLead, toast } = useApp();
  const [missed, setMissed] = useState<CallIn[]>([]);
  const told = useRef<Set<string> | null>(null);
  const alerts = calling?.settings.alerts;

  const load = useCallback(async () => {
    let rows: CallIn[];
    try {
      rows = await api.get<CallIn[]>('/phone/calls-in/unseen');
    } catch {
      return; // Checked again in a minute; a server restarting isn't worth a message.
    }
    setMissed(rows);
    for (const r of rows) if (r.result === 'voicemail' && !r.transcript) writeOut(r.id);
    // The first check only notes what's there: those came in while the app was closed and wait in the bar.
    if (!told.current) {
      told.current = new Set(rows.map((r) => r.id));
      return;
    }
    const fresh = rows.filter((r) => !told.current!.has(r.id));
    for (const r of fresh) told.current.add(r.id);
    if (!fresh.length) return;
    for (const r of fresh) notify(`${CALL_IN_LABEL[r.result]}: ${r.lead_name || fmtPhone(r.from_e164)} · ${fmtDateTime(r.started_at)}`, 'missed', r.lead_id);
    if (alerts?.sound) chime();
    if (alerts?.desktop && 'Notification' in window && Notification.permission === 'granted') {
      for (const r of fresh) {
        const n = new Notification(`${CALL_IN_LABEL[r.result]}: ${r.lead_name || fmtPhone(r.from_e164)}`, {
          body: `${fmtDateTime(r.started_at)} · ${fmtPhone(r.from_e164)}${r.transcript ? ` · "${r.transcript.slice(0, 120)}"` : ''}`,
          tag: `call-in:${r.id}`,
        });
        n.onclick = () => {
          window.focus();
          if (r.lead_id) openLead(r.lead_id);
          n.close();
        };
      }
    }
  }, [alerts?.sound, alerts?.desktop, openLead]);

  useEffect(() => {
    if (!on) return;
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, [on, load]);

  const dismiss = async (id: string) => {
    setMissed((m) => m.filter((x) => x.id !== id));
    try {
      await api.post(`/phone/calls-in/${id}/seen`, {});
    } catch (e) {
      toast(`Couldn't mark it seen: ${(e as Error).message}`, 'error');
    }
  };
  return { missed, dismiss, reload: load };
}

/** The call bar's list of missed calls and voicemails: play, open the lead on the Calling screen, or dismiss. */
export function MissedPanel({ missed, dismiss, close }: { missed: CallIn[]; dismiss: (id: string) => Promise<void>; close: () => void }) {
  const { openLead } = useApp();
  return (
    <div className="call-bar-panel missed-calls" aria-label="Missed calls">
      {missed.length === 0 ? <span className="help">No missed calls.</span> : (
        <ul>
          {missed.map((c) => (
            <li key={c.id}>
              <div className="row">
                <b>{CALL_IN_LABEL[c.result]}</b>
                <span>{c.lead_name || 'Unknown caller'}</span>
                <span className="num">{fmtPhone(c.from_e164)}</span>
                <span className="muted">{fmtDateTime(c.started_at)}</span>
                <span className="grow" />
                {c.lead_id ? (
                  <button className="btn primary small" onClick={() => { void dismiss(c.id); openLead(c.lead_id!); close(); }} title="Open their lead on the Calling screen">Open lead</button>
                ) : <span className="muted">no lead has this number</span>}
                <BlockButton e164={c.from_e164} done={() => { for (const x of missed) if (x.from_e164 === c.from_e164) void dismiss(x.id); }} />
                <button className="btn small" onClick={() => void dismiss(c.id)} aria-label="Dismiss">Done</button>
              </div>
              <Voicemail c={c} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
