import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { describeCallback, differentZone, readCallback, toWall } from '../when';
import { api, fmtPhone, newKey, type LeadDetail } from '../api';
import { useApp } from '../App';
import { CopyLeadLink, copyCalendarTag } from '../components/LeadDetails';
import { calendarTag } from '../../shared/leadLink';
import { isTyping, keyLabel, normKey, type KeyMap } from '../shortcuts';
import { getStored, setStored } from '../storage';
import { outcomeDef, savesInstantly } from '../../shared/outcomes';
import { buttonClass, type ButtonInfo } from '../../shared/buttons';
import { CustomFieldInput } from '../components/CustomFieldInput';
import { usePhone } from '../phone';
import { endedWords } from '../components/CallBar';
import { EveryButton } from './CallingPanels';

// The "log the call" form on the Calling screen: number used, outcome, callback time, minutes and note.
// It shows the first-call buttons, or the appointment buttons once the lead has an appointment, or every button.
// Onspot! sets the appointment for right now and switches straight to the appointment buttons to log how it went.

/** The caller ID you used last: a new call starts on it (New number sets it to the number just bought). */
export const LAST_NUMBER_KEY = 'mpcrm.lastNumber';

/** One attempt on the current lead: how many dials, when the timer started, which number was dialed. */
export interface Attempt {
  dials: number;
  timerStart: number | null;
  /** When you first pressed Dial for this attempt (with or without the timer). */
  dialedAt: number | null;
  to: string | null;
  /** When this lead came on screen, for the time spent on it. */
  shownAt: number;
  /** Calls placed from the computer for this attempt: they're saved with the call, and give it its ring and talk time. */
  dialIds: string[];
}

/** What you had entered, put back after an undo. */
export interface FormValues {
  /** The button picked (an outcome's own button has the outcome's code). */
  button: string | null;
  /** Callback picker: the day and the optional time, as typed. */
  day: string;
  time: string;
  minutes: string;
  note: string;
  numberId: string | null;
  /** The "Do not call" tick. */
  doNotCall?: boolean;
  /** The "Left voicemail" tick. */
  leftVoicemail?: boolean;
  /** Objection codes you picked. */
  objections?: string[];
}

export interface Saved {
  callId: string;
  leadId: string;
  name: string;
  label: string;
  dials: number;
  at: number;
  /** The lead's time zone, so an undone callback comes back in their time. */
  tz: string | null;
  /** The lead's number this call was to. */
  phone?: string | null;
  /** Appt set with "Run it now": stay on this lead, with its appointment buttons. */
  onTheSpot?: boolean;
}

function Timer({ start, onReset }: { start: number; onReset: () => void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((now - start) / 1000));
  return (
    <span className="timer" title="Started when you dialed. Fills talk minutes when someone picked up.">
      ⏱ {Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}
      <button className="btn small" onClick={onReset} aria-label="Reset timer">Reset</button>
    </span>
  );
}

/**
 * Log a call made on another phone (Sideline) with one keypress plus Enter.
 * Phase 2 replaces "log" with "call" but keeps this outcome panel.
 */
export function LogCall({
  d, showAll, onToggleAll, attempt, setDials, resetTimer, restore, active, onSaved, onRefresh, dialCounter = true, callerId = true, onCallerId, popup = false,
}: {
  /**
   * Calling from the computer: the outcomes open in a popup when a call to this lead ends (or when you press an
   * outcome key), dials count themselves, and the caller IDs are only the numbers on your Twilio account.
   */
  popup?: boolean;
  /** Told the caller ID picked, so a call from the computer goes out from it. */
  onCallerId?: (numberId: string | null) => void;
  d: LeadDetail;
  /** Show the dial counter and timer. */
  dialCounter?: boolean;
  /** Show which of your numbers you called from; hidden, the call keeps the number it would have picked. */
  callerId?: boolean;
  /** Every button, not only the ones whose condition is true for this lead. */
  showAll: boolean;
  /** Turns "Every button" on or off: in the popup (calling from the computer), its switch and key are there. */
  onToggleAll: () => void;
  attempt: Attempt;
  setDials: (n: number) => void;
  resetTimer: () => void;
  restore: FormValues | null;
  /** False for a moment after you move on, until the next lead is on screen: keys wait. */
  active: boolean;
  onSaved: (s: Saved) => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const { meta, toast, keys, calling } = useApp();
  const [twilioIds, setTwilioIds] = useState<{ checked: boolean; e164s: string[] } | null>(null);
  useEffect(() => {
    api.get<{ checked: boolean; e164s: string[] }>('/phone/caller-ids').then(setTwilioIds, (e: Error) => toast(`Couldn't check your Twilio numbers: ${e.message}`, 'error'));
  }, [popup]); // eslint-disable-line react-hooks/exhaustive-deps
  // Calling from the computer, only your Twilio numbers; copying the number, only your own (manual) phones.
  const activeNumbers = useMemo(() => {
    const twilio = (n: { e164: string; provider?: string }) => n.provider === 'twilio' || !!twilioIds?.e164s.includes(n.e164);
    return (meta?.numbers ?? []).filter((n) => n.status !== 'retired' && (popup ? !twilioIds?.checked || twilio(n) : !twilio(n)));
  }, [meta, twilioIds, popup]);
  const defaultNumber = useMemo(() => {
    const pref = d.state?.preferred_number_id;
    if (pref && activeNumbers.some((n) => n.id === pref)) {
      return { id: pref, why: d.state?.status === 'appointment_set' ? 'number this appointment was set from' : 'number last used with this lead', known: true };
    }
    const last = getStored(LAST_NUMBER_KEY);
    if (last && activeNumbers.some((n) => n.id === last)) return { id: last, why: 'your last used number', known: false };
    return { id: activeNumbers[0]?.id ?? '', why: activeNumbers[0] ? 'first active number' : '', known: false };
  }, [d, activeNumbers]);

  const [numberId, setNumberId] = useState(restore?.numberId ?? defaultNumber.id);
  useEffect(() => onCallerId?.(numberId || null), [numberId, onCallerId]);
  const [button, setButton] = useState<string | null>(restore?.button ?? null);
  const [day, setDay] = useState(restore?.day ?? '');
  const [time, setTime] = useState(restore?.time ?? '');
  const [minutes, setMinutes] = useState(restore?.minutes ?? '');
  const [note, setNote] = useState(restore?.note ?? '');
  const [doNotCall, setDoNotCall] = useState(!!restore?.doNotCall);
  const [leftVm, setLeftVm] = useState(!!restore?.leftVoicemail);
  const [objections, setObjections] = useState<string[]>(restore?.objections ?? []);
  // Fields the picked button asks for, as typed.
  const [asked, setAsked] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [key, setKey] = useState(newKey());
  const dayRef = useRef<HTMLInputElement>(null);
  // The popup: opens when a call to this lead ends, closes when you call again, save, or press Esc.
  const { call, waiting } = usePhone();
  const [open, setOpen] = useState(!!restore?.button);
  const endedAt = call?.leadId === d.lead.id && call.endedAt && call.endedAt > attempt.shownAt ? call.endedAt : null;
  useEffect(() => { if (popup && endedAt) setOpen(true); }, [popup, endedAt]);
  // A call waiting out the cooldown counts: you called again.
  const onCall = (call?.leadId === d.lead.id && !call.endedAt) || waiting?.leadId === d.lead.id;
  useEffect(() => { if (onCall) setOpen(false); }, [onCall]);

  // No number yet, or one this mode doesn't offer (a Twilio number while copying, or back): the default one.
  useEffect(() => {
    if ((!numberId && defaultNumber.id) || (numberId && !activeNumbers.some((n) => n.id === numberId))) setNumberId(defaultNumber.id);
  }, [defaultNumber.id, activeNumbers]); // eslint-disable-line react-hooks/exhaustive-deps

  // The buttons that show for this lead now (its side, or every button), and the one an undone call is put back with.
  const buttons = useMemo(
    () => (meta?.buttons ?? []).filter((b) => !b.hidden && (showAll || b.id === restore?.button || !d.hidden_buttons?.includes(b.id))),
    [meta, showAll, d.hidden_buttons, restore?.button],
  );
  // Only appointment outcomes showing: the box says so, as the Appointment side did.
  const apptOnly = buttons.length > 0 && buttons.every((b) => b.side === 'appointment');
  // Onspot!: the Appt set button, pressed for right now. Offered beside it on the first-call side.
  const apptSetButton = apptOnly ? null : buttons.find((b) => outcomeDef(b.outcome)?.apptSet) ?? null;
  // This lead's appointment was set Onspot: the appointment buttons say so.
  const onspot = apptOnly && !!d.appointment?.on_the_spot;
  const buttonOf = useCallback((id: string | null) => (id ? (meta?.buttons ?? []).find((b) => b.id === id) ?? null : null), [meta]);
  const picked = buttonOf(button);
  const code = picked?.outcome ?? null;
  const outcomeOf = useCallback((b: ButtonInfo | null) => (b ? meta?.outcome_codes.find((o) => o.code === b.outcome) ?? null : null), [meta]);
  const outcome = outcomeOf(picked);
  const needsWhen = !!outcome?.requires_callback_time;
  // Appt set: the appointment's day and time, optional, typed like a callback.
  const apptWhen = !!outcomeDef(code)?.apptSet;
  const objectionCodes = useMemo(() => meta?.objection_codes ?? [], [meta]);
  const asksObjections = !!outcomeDef(code)?.objections && objectionCodes.length > 0;
  const toggleObjection = useCallback((c: string) => setObjections((v) => (v.includes(c) ? v.filter((x) => x !== c) : [...v, c])), []);
  const changed = numberId !== defaultNumber.id;

  const choose = useCallback((id: string) => {
    const b = buttonOf(id);
    if (!b) return;
    if (b.confirm && !window.confirm(`${b.label}: are you sure?`)) return;
    setButton(id);
    setAsked(Object.fromEntries(d.custom.filter((f) => b.asks.includes(f.field_id)).map((f) => [f.field_id, f.value ?? ''])));
    // A button that asks for your fields waits for Enter, so you can fill them in.
    if (b.asks.length) {
      setTimeout(() => (document.querySelector('.asked-fields input, .asked-fields select') as HTMLElement | null)?.focus(), 0);
      return;
    }
    const c = b.outcome;
    const o = outcomeOf(b);
    if (o?.requires_callback_time) {
      setDay((v) => v || 'tomorrow');
      setTimeout(() => { dayRef.current?.focus(); dayRef.current?.select(); }, 0);
      return;
    }
    if (outcomeDef(c)?.apptSet) {
      setTimeout(() => dayRef.current?.focus(), 0);
      return;
    }
    // Outcomes set to save without Enter (by default No answer, Bad number and No show) save straight away; Undo still catches a wrong key.
    if (calling?.settings.instant_save !== false && o && savesInstantly(o, calling?.settings.instant_outcomes)) void saveRef.current(id);
  }, [buttonOf, outcomeOf, calling, d.custom]);

  // Talk time from the timer, only when someone picked up and you didn't type minutes yourself.
  const timerSeconds = (o: typeof outcome) =>
    attempt.timerStart && o?.counts_as_human_contact && calling?.settings.use_timer !== false
      ? Math.round((Date.now() - attempt.timerStart) / 1000)
      : null;

  /** `onTheSpot`: Appt set, and you're running it now (Shift+Enter): the appointment is now, whatever day was typed. */
  const save = useCallback(async (buttonNow: string | null = button, onTheSpot = false) => {
    const b = buttonOf(buttonNow);
    const codeNow = b?.outcome ?? null;
    if (!b || !codeNow || saving) return;
    const o = outcomeOf(b);
    const cb = o?.requires_callback_time ? readCallback(day, time, new Date(), d.lead.time_zone) : null;
    const isApptSet = !!outcomeDef(codeNow)?.apptSet;
    const spot = onTheSpot && isApptSet;
    const appt = spot ? { at: new Date(), anyTime: false } : isApptSet && day.trim() ? readCallback(day, time, new Date(), d.lead.time_zone) : null;
    const bad = cb && 'error' in cb ? cb : appt && 'error' in appt ? appt : null;
    if (bad) {
      toast(bad.error, 'error');
      dayRef.current?.focus();
      return;
    }
    setSaving(true);
    try {
      const r = await api.post<{ call_id: string }>(`/leads/${d.lead.id}/calls`, {
        idempotency_key: key,
        from_number_id: numberId || null,
        to_e164: attempt.to,
        outcome_code: codeNow,
        button_id: b.id,
        fields: b.asks.length ? Object.fromEntries(b.asks.filter((f) => Object.hasOwn(asked, f)).map((f) => [f, asked[f]!.trim() || null])) : null,
        callback_due_at: cb && !('error' in cb) ? cb.at.toISOString() : null,
        callback_any_time: cb && !('error' in cb) ? cb.anyTime : null,
        appointment_for: appt && !('error' in appt) ? toWall(appt) : null,
        on_the_spot: spot,
        do_not_call: doNotCall,
        left_voicemail: leftVm,
        // Called from the computer: talk time comes from the calls themselves, unless you typed minutes.
        talk_seconds: minutes ? Number(minutes) * 60 : attempt.dialIds.length ? null : timerSeconds(o),
        dial_ids: attempt.dialIds,
        dial_count: attempt.dials,
        lead_seconds: Math.round((Date.now() - attempt.shownAt) / 1000),
        dialed_at: attempt.dialedAt ? new Date(attempt.dialedAt).toISOString() : null,
        note: note || null,
        objections: outcomeDef(codeNow)?.objections ? objections.map((c) => ({ code: c })) : [],
      });
      if (numberId) setStored(LAST_NUMBER_KEY, numberId);
      setButton(null);
      // Onspot!: straight on to how the appointment went, so the popup stays open with the appointment buttons.
      setOpen(spot);
      setDay('');
      setTime('');
      setMinutes('');
      setNote('');
      setDoNotCall(false);
      setLeftVm(false);
      setObjections([]);
      setAsked({});
      setKey(newKey());
      await onSaved({
        callId: r.call_id, leadId: d.lead.id, name: [d.lead.first_name, d.lead.last_name].filter(Boolean).join(' ') || 'this lead',
        label: `${spot ? 'Onspot!' : b.label}${leftVm ? ', voicemail' : ''}${doNotCall ? ', do not call' : ''}`, dials: attempt.dials, at: Date.now(),
        tz: d.lead.time_zone ?? null, onTheSpot: spot, phone: attempt.to ?? d.state?.active_phone_e164 ?? d.lead.phone_e164,
      });
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setSaving(false);
    }
  }, [button, buttonOf, outcomeOf, asked, saving, day, time, key, numberId, minutes, note, doNotCall, leftVm, objections, d.lead.id, toast, onSaved, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  const saveRef = useRef(save);
  saveRef.current = save;

  // Layout effect: the hotkeys are live as soon as the lead is on screen, so a fast keypress isn't lost.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('.modal-back') || !active) return;
      if (e.key === 'Enter' && button && (!isTyping(e) || e.ctrlKey || e.metaKey || ['callback-day', 'callback-time', 'log-note', 'log-minutes'].includes((e.target as HTMLElement).id) || !!(e.target as HTMLElement).closest?.('.asked-fields'))) {
        e.preventDefault();
        void save(button, e.shiftKey);
        return;
      }
      if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape') {
        if (button) setButton(null);
        else setOpen(false);
        return;
      }
      // Shift + 1-9 picks an objection while the chips are showing.
      const digit = /^Digit([1-9])$/.exec(e.code);
      if (e.shiftKey && digit && asksObjections) {
        const o = objectionCodes[Number(digit[1]) - 1];
        if (o) {
          e.preventDefault();
          toggleObjection(o.code);
        }
        return;
      }
      // Calling from the computer, "Every button" lives in the outcome popup: its key works while the popup is open.
      if (popup && (open || button) && keys.actions.switch_mode?.includes(normKey(e.key))) {
        e.preventDefault();
        onToggleAll();
        return;
      }
      if (keys.actions.do_not_call?.includes(normKey(e.key))) {
        e.preventDefault();
        setDoNotCall((v) => !v);
        return;
      }
      if (apptSetButton && keys.actions.onspot?.includes(normKey(e.key))) {
        e.preventDefault();
        void save(apptSetButton.id, true);
        return;
      }
      if (keys.actions.voicemail?.includes(normKey(e.key))) {
        e.preventDefault();
        setLeftVm((v) => !v);
        return;
      }
      // Action keys win over outcome keys (Settings warns about clashes).
      if (Object.values(keys.actions).some((ks) => ks.includes(normKey(e.key)))) return;
      // A key two buttons share goes to the first one showing for this lead.
      const k = normKey(e.key);
      const c = [...(keys.outcomes.first_call.get(k) ?? []), ...(keys.outcomes.appointment.get(k) ?? [])].find((id) => buttons.some((b) => b.id === id));
      if (c) {
        e.preventDefault();
        choose(c);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keys, button, buttons, save, choose, active, asksObjections, objectionCodes, toggleObjection, apptSetButton, popup, open, onToggleAll]);

  if (!d.lead.phone_e164 && !d.lead.other_phones.some((p) => p.e164)) return <p className="error">This lead has no valid phone number.</p>;
  if (d.state?.status === 'dead') return <RestoreBox d={d} onSaved={onRefresh} label={d.state.block_reason ? `${d.state.block_reason}.` : askedNotToCall(d) ? 'Asked not to be called again. This lead is in the dead pile.' : 'This lead is in the dead pile.'} />;

  const k = (a: keyof KeyMap['actions']) => keyLabel(keys.actions[a]?.[0] ?? '');
  const counter = dialCounter && !popup;
  // Calling from the computer, each dial placed is counted: nothing to adjust.
  const realDials = calling?.settings.dial_method === 'computer';
  const outcomeArea = (
    <>
      {apptOnly && (
        <div className="mode-label">
          How the appointment went
          {onspot && <span className="onspot-ticket" title="Set and run on this call (Onspot!)">✓ Onspot</span>}
        </div>
      )}
      <div className="outcomes" role="group" aria-label={apptOnly ? 'Appointment outcome' : 'Outcome'}>
        {buttons.map((b) => (
          <button key={b.id} className={`${button === b.id ? 'active' : ''} ${outcomeDef(b.outcome)?.marksDead ? 'dead' : ''} ${buttonClass(b)}`} onClick={() => choose(b.id)}
            title={b.tooltip || undefined}>
            {keys.outcomeKey[b.id] && <kbd>{keyLabel(keys.outcomeKey[b.id]!)}</kbd>}{b.label}
          </button>
        ))}
        {apptSetButton && (
          <button className="onspot" onClick={() => void save(apptSetButton.id, true)} disabled={saving}
            title="You're presenting right now: saves the appointment as set for now and switches to the appointment buttons, so you log how it went">
            {k('onspot') && <kbd>{k('onspot')}</kbd>}Onspot!
          </button>
        )}
        <label className={`choice-inline vm ${leftVm ? 'active' : ''}`} title="You left a voicemail on this call. Saved with the call and in the Reports export.">
          <input type="checkbox" checked={leftVm} onChange={(e) => setLeftVm(e.target.checked)} />
          {k('voicemail') && <kbd>{k('voicemail')}</kbd>}Left voicemail
        </label>
        <label className={`choice-inline dnc ${doNotCall ? 'active' : ''}`} title="They asked not to be called again. Pick what happened on the call too; the lead goes to the dead pile.">
          <input type="checkbox" checked={doNotCall} onChange={(e) => setDoNotCall(e.target.checked)} />
          {k('do_not_call') && <kbd>{k('do_not_call')}</kbd>}Do not call
        </label>
      </div>
      {button && asksObjections && (
        <div className="objections" role="group" aria-label="Objections">
          <span className="help">What held them back? (optional)</span>
          {objectionCodes.map((o, i) => (
            <button key={o.code} className={objections.includes(o.code) ? 'active' : undefined} aria-pressed={objections.includes(o.code)} onClick={() => toggleObjection(o.code)}>
              {i < 9 && <kbd>⇧{i + 1}</kbd>}{o.label}
            </button>
          ))}
        </div>
      )}
      {picked && picked.asks.length > 0 && (
        <div className="row asked-fields" role="group" aria-label="Fields this button asks for">
          {d.custom.filter((f) => picked.asks.includes(f.field_id)).map((f) => (
            <label key={f.field_id} className="field">
              <span>{f.label}{f.required && <em className="warn"> (needed)</em>}</span>
              <CustomFieldInput field={f} value={asked[f.field_id] ?? ''} onChange={(v) => setAsked((a) => ({ ...a, [f.field_id]: v }))} />
            </label>
          ))}
        </div>
      )}
      {button && (
        <div className="row" style={{ alignItems: 'flex-end' }}>
          {(needsWhen || apptWhen) && (() => {
            const cb = readCallback(day, time, new Date(), d.lead.time_zone);
            const theirs = differentZone(d.lead.time_zone);
            return (
              <div className="callback-picker">
                <label className="field">
                  <span>{apptWhen ? 'Appointment on (optional)' : 'Call back on'}</span>
                  <input id="callback-day" ref={dayRef} value={day} onChange={(e) => setDay(e.target.value)} onFocus={(e) => e.target.select()}
                    placeholder="t, m, fri, 10/24" style={{ width: 120 }} autoComplete="off" />
                </label>
                <label className="field">
                  <span>At (optional{theirs ? ', their time' : ''})</span>
                  <input id="callback-time" value={time} onChange={(e) => setTime(e.target.value)} placeholder="any time" style={{ width: 90 }} autoComplete="off" />
                </label>
                {apptWhen && <CopyLeadLink leadId={d.lead.id} label="Copy link for Unitrust" />}
                {apptWhen && <button type="button" className="btn small" onClick={() => void copyCalendarTag(d.lead, toast)} title="What you type into your calendar">Copy {calendarTag(d.lead)}</button>}
                <span className={'error' in cb ? 'help warn' : 'help'} aria-live="polite">{'error' in cb ? (day ? cb.error : apptWhen ? 'Leave blank if you don\'t know yet; Unitrust fills it in.' : '') : describeCallback(cb, new Date(), d.lead.time_zone)}</span>
              </div>
            );
          })()}
          <label className="field">
            <span>Talk minutes {attempt.timerStart && outcome?.counts_as_human_contact ? '(blank: from the timer)' : '(optional)'}</span>
            <input id="log-minutes" type="number" min={0} max={600} value={minutes} onChange={(e) => setMinutes(e.target.value)} style={{ width: 90 }} />
          </label>
          <label className="field" style={{ flex: 1, minWidth: 200 }}>
            <span>Note (optional)</span>
            <input id="log-note" value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <button className="btn primary" onClick={() => void save()} disabled={saving}>Save <kbd>Enter</kbd></button>
          {apptWhen && (
            <button className="btn" onClick={() => void save(button, true)} disabled={saving}
              title="Onspot: saves the appointment as set for now, stays on this lead and shows its appointment buttons, so you log how it went when you're done">
              Onspot! <kbd>⇧Enter</kbd>
            </button>
          )}
          <button className="btn" onClick={() => setButton(null)}>Cancel <kbd>Esc</kbd></button>
        </div>
      )}
      {!button && (
        <p className="help">
          {saveHelp(apptOnly, calling?.settings.instant_save !== false ? buttons.filter((b) => { const o = outcomeOf(b); return !!o && savesInstantly(o, calling?.settings.instant_outcomes); }) : [], buttons.length)}{' '}
          {!popup && !realDials && <>Dialed more than once? Press <kbd>{k('dials_up')}</kbd> for each extra dial first.</>}
        </p>
      )}
    </>
  );
  return (
    <div className={`log-box${apptOnly ? ' appointment' : ''}`}>
      <div className="row">
        {counter && <div className="dial-counter" aria-label="Dials this attempt">
          {!realDials && <button className="btn small" onClick={() => setDials(attempt.dials - 1)} disabled={attempt.dials <= 1} aria-label="One less dial">− <kbd>{k('dials_down')}</kbd></button>}
          <b>{attempt.dials}</b> dial{attempt.dials === 1 ? '' : 's'}
          {!realDials && <button className="btn small" onClick={() => setDials(attempt.dials + 1)} aria-label="One more dial">+ <kbd>{k('dials_up')}</kbd></button>}
        </div>}
        {counter && attempt.timerStart && <Timer start={attempt.timerStart} onReset={resetTimer} />}
        {attempt.to && attempt.to !== d.lead.phone_e164 && <span className="warn">Dialing {fmtPhone(attempt.to)}</span>}
      </div>
      {callerId && <div className="row">
        <label className="field caller-id">
          <span>Caller ID used {defaultNumber.why && !changed && <em>({defaultNumber.why})</em>}</span>
          <select value={numberId} onChange={(e) => setNumberId(e.target.value)} style={changed && defaultNumber.known ? { borderColor: 'var(--warn)' } : undefined}>
            <option value="">Not recorded</option>
            {activeNumbers.map((n) => (
              <option key={n.id} value={n.id}>{n.label ? `${n.label} · ` : ''}{fmtPhone(n.e164)}{n.reputation_status === 'flagged' ? ' (flagged)' : ''}</option>
            ))}
          </select>
        </label>
        {changed && defaultNumber.known && (() => {
          // Only worth a warning when this lead already knows you by another number.
          const n = activeNumbers.find((x) => x.id === defaultNumber.id);
          const shown = n ? `${n.label ? `${n.label}, ` : ''}${fmtPhone(n.e164)}` : 'another number';
          return (
            <span className="warn">
              {d.state?.status === 'appointment_set'
                ? `This lead's appointment was set from ${shown}. They may not pick up a number they don't know.`
                : `You've reached this lead before from ${shown}. They may not pick up a number they don't know.`}
            </span>
          );
        })()}
        {!(changed && defaultNumber.known) && (() => {
          // You call leads from a number in their county's area code. Say so when this one isn't, and offer one that is.
          const codes = d.county_area_codes ?? [];
          const chosen = activeNumbers.find((x) => x.id === numberId);
          if (!codes.length || !chosen || codes.includes(chosen.e164.slice(2, 5))) return null;
          const local = activeNumbers.find((x) => codes.includes(x.e164.slice(2, 5)) && x.reputation_status !== 'flagged');
          return (
            <span className="warn">
              {d.lead.county ?? 'This county'} uses {codes.join('/')}; this number is {chosen.e164.slice(2, 5)}.{' '}
              {local && (
                <button className="btn small" onClick={() => setNumberId(local.id)}>
                  Use {local.label ? `${local.label}, ` : ''}{fmtPhone(local.e164)}
                </button>
              )}
            </span>
          );
        })()}
        {activeNumbers.length === 0 && <span className="help">Add your numbers on the Numbers page to record which one you used.</span>}
      </div>}
      {!popup ? outcomeArea : open || button ? (
        <div className="outcome-pop-back">
          <div className={`modal outcome-pop log-box${apptOnly ? ' appointment' : ''}`} role="dialog" aria-label="How did the call go?">
            <header className="row">
              <b>{[d.lead.first_name, d.lead.last_name].filter(Boolean).join(' ') || 'This lead'}</b>
              {call?.leadId === d.lead.id && call.endedAt && <span className="muted">{endedWords(call)}</span>}
              {attempt.dials > 1 && <span className="muted">· {attempt.dials} dials</span>}
              <span className="grow" />
              <EveryButton on={showAll} onChange={onToggleAll} hotkey={k('switch_mode')} />
              <button className="btn small" onClick={() => { setButton(null); setOpen(false); }}>Close <kbd>Esc</kbd></button>
            </header>
            {outcomeArea}
          </div>
        </div>
      ) : (
        <div className="row">
          <button className="btn" onClick={() => setOpen(true)}>Log an outcome</button>
          <span className="help">The outcomes open when the call ends, or press an outcome key.</span>
        </div>
      )}
      {d.state?.status === 'invalid' && <RestoreBox d={d} onSaved={onRefresh} label={d.state.block_reason ? `${d.state.block_reason}.` : 'Marked as a bad number.'} />}
    </div>
  );
}

/** How saving works on this side, e.g. "No answer and Bad number save right away; the others save with Enter." */
function saveHelp(apptOnly: boolean, instant: { label: string }[], total: number): string {
  const after = apptOnly ? 'After the appointment' : 'After the call';
  if (!instant.length) return `${after}, press the outcome key, then Enter.`;
  const names = instant.map((o) => o.label);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  const verb = names.length > 1 ? 'save' : 'saves';
  return `${after}, press the outcome key. ${list} ${verb} right away${instant.length < total ? '; the others save with Enter' : ''}.`;
}

function RestoreBox({ d, onSaved, label }: { d: LeadDetail; onSaved: () => Promise<void>; label: string }) {
  const { toast } = useApp();
  const restore = async () => {
    try {
      await api.post(`/leads/${d.lead.id}/actions`, { action: 'restore', reason: 'restored from calling screen' });
      toast('Lead restored to the queue');
      await onSaved();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  return (
    <div className="card" style={{ marginTop: 10 }}>
      {label} <button className="btn small" onClick={restore}>Restore to queue</button>
    </div>
  );
}

/** The lead's latest call has the "Do not call" tick. */
function askedNotToCall(d: LeadDetail) {
  const last = d.calls.filter((c) => !c.voided_at).sort((a, b) => b.requested_at.localeCompare(a.requested_at))[0];
  return !!last?.outcomes.some((o) => !o.superseded && o.do_not_call);
}
