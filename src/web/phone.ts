import { useSyncExternalStore } from 'react';
import { api, newKey } from './api';
import { getStored, setStored } from './storage';
import { INCOMING_RING_SECONDS, legDone, type DialStarted, type DialState, type LegStatus, type PhoneProviderName, type PhoneToken, type RoomStatus } from '../shared/phone';

// The phone on the Calling screen when you call from the computer (Settings → Calling, dial method "computer"). One
// for the whole app, so a call carries on while you move to the next lead. Twilio's calling library does the call; until
// your Twilio keys are saved the fake phone stands in (it "rings" and "answers" with no sound), so the flow works
// before Twilio is set up. Each dial is told to the server (domain/phone.ts), which fills in ring and talk time.
// Someone calling one of your numbers back rings here too (the "incoming" TwiML Bin rings this phone's identity).

const INPUT_KEY = 'mpcrm.phone.input';
const OUTPUT_KEY = 'mpcrm.phone.output';

export type LiveState = 'connecting' | 'ringing' | 'answered' | 'ended' | 'failed';

export interface LiveCall {
  /** The dial on the server; none for a call that came in. */
  dialId: string | null;
  leadId: string | null;
  /** The lead's name, when one has the number. */
  name: string | null;
  direction: 'out' | 'in';
  /** The other end: the lead's number you called, or the number that called you. */
  to: string;
  from: string | null;
  state: LiveState;
  startedAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  muted: boolean;
  error: string | null;
  /** You pressed Hang up (otherwise the other end did, or it never connected). */
  byYou: boolean;
  /** How Twilio says the lead's call ended, when it says (busy, no-answer...): 3-way calls only. */
  cause: LegStatus | null;
  /** A 3-way call: the lead and the people you added, as Twilio last said. */
  room: RoomStatus | null;
}

/** What the call bar's Call button calls: the lead on the Calling screen, which sets it. */
export interface CallTarget {
  leadId: string;
  name: string | null;
  number: string;
  call(): void;
  /** Your caller ID is burned: buy another (Twilio only). */
  newNumber?(): void;
}

export interface AudioDevice {
  id: string;
  label: string;
}

export interface PhoneSnapshot {
  provider: PhoneProviderName | null;
  /** Signing in to Twilio failed, or the microphone was refused: in words. */
  error: string | null;
  /** The call on now, or the last one (until the next dial). */
  call: LiveCall | null;
  /** Someone calling you, not answered yet: their number, and the lead it's from if one has it. */
  incoming: { from: string; leadId: string | null; name: string | null; since: number } | null;
  /** The lead the Call button calls, while the Calling screen shows one. */
  target: CallTarget | null;
  /** The auto-dialer is counting down to call this lead (the target) at this time. */
  autoDial: { leadId: string; at: number } | null;
  /**
   * You pressed Begin autodialer: after each save or skip the next lead is called after the countdown. Off each time
   * the app opens, and turned off by Stop or by a call coming in.
   */
  autoOn: boolean;
  inputs: AudioDevice[];
  outputs: AudioDevice[];
  input: string;
  output: string;
  /** This browser can pick the speaker (Chrome and the desktop app can; Firefox can't). */
  outputPickable: boolean;
}

/** One placed call, as a backend gives it. */
interface Line {
  hangup(): void;
  mute(on: boolean): void;
  /** Keypad tones, for getting through a phone menu. */
  digits(d: string): void;
  /** A 3-way call: add someone, put someone on hold, drop someone you added. */
  room?: {
    add(to: string): Promise<RoomStatus>;
    hold(sid: string, on: boolean): Promise<RoomStatus>;
    drop(sid: string): Promise<RoomStatus>;
  };
}
type LineEvent = { state: Exclude<DialState, 'requested'>; sid?: string | null; error?: string | null; cause?: LegStatus | null };

/** What a dial needs besides the number: 3-way or not, and where the room's news goes. */
interface DialOpts {
  threeWay: boolean;
  onRoom(r: RoomStatus): void;
  /** Something about the call worth saying that doesn't end it. */
  onProblem(m: string): void;
}

/** A call ringing in, as a backend gives it. */
interface Ring {
  from: string;
  accept(on: (e: LineEvent) => void): Line;
  reject(): void;
  /** The caller gave up (or the call was taken elsewhere) before you answered. */
  onGone(f: () => void): void;
}

interface Backend {
  provider: PhoneProviderName;
  dial(to: string, callerId: string | null, dialId: string, on: (e: LineEvent) => void, opts: DialOpts): Promise<Line>;
  /** The practice phone only: rings as if this number called. */
  practiceRing?(from: string): void;
  setInput(id: string): Promise<void>;
  setOutput(id: string): Promise<void>;
  destroy(): void;
}

/** Pretends to call: rings at once, "answers" after a few seconds, and stays on until you hang up. */
function fakeBackend(incoming: (r: Ring) => void): Backend {
  return {
    provider: 'fake',
    practiceRing(from) {
      let gone: (() => void) | null = null;
      const t = setTimeout(() => gone?.(), INCOMING_RING_SECONDS * 1000);
      incoming({
        from,
        accept(on) {
          clearTimeout(t);
          let done = false;
          setTimeout(() => on({ state: 'answered' }), 0);
          return { hangup: () => { if (!done) { done = true; on({ state: 'ended' }); } }, mute() {}, digits() {} };
        },
        reject: () => clearTimeout(t),
        onGone: (f) => { gone = f; },
      });
    },
    async dial(_to, _from, _id, on, opts) {
      let done = false;
      // A pretend room: the people you add "answer" after two seconds.
      const room: RoomStatus = { lead: { sid: 'practice-lead', status: 'ringing', hold: false }, others: [] };
      const show = () => { opts.onRoom(structuredClone(room)); return Promise.resolve(structuredClone(room)); };
      const t1 = setTimeout(() => !done && on({ state: 'ringing' }), 300);
      const t2 = setTimeout(() => { if (done) return; room.lead!.status = 'in-progress'; on({ state: 'answered' }); if (opts.threeWay) void show(); }, 4_000);
      return {
        hangup() {
          if (done) return;
          done = true;
          clearTimeout(t1);
          clearTimeout(t2);
          on({ state: 'ended' });
        },
        mute() {},
        digits() {},
        room: opts.threeWay ? {
          add(to) {
            const o = { sid: `practice-${room.others.length + 1}`, to, status: 'ringing' as LegStatus, hold: false };
            room.others.push(o);
            setTimeout(() => { if (!done && o.status === 'ringing') { o.status = 'in-progress'; void show(); } }, 2_000);
            return show();
          },
          hold(sid, hold) {
            const who = room.lead?.sid === sid ? room.lead : room.others.find((x) => x.sid === sid);
            if (who) who.hold = hold;
            return show();
          },
          drop(sid) {
            const o = room.others.find((x) => x.sid === sid);
            if (o) o.status = 'completed';
            return show();
          },
        } : undefined,
      };
    },
    async setInput() {},
    async setOutput() {},
    destroy() {},
  };
}

type TwilioCall = import('@twilio/voice-sdk').Call;

/** A Twilio call's events, in our words. */
function follow(call: TwilioCall, on: (e: LineEvent) => void) {
  const sid = () => call.parameters?.CallSid ?? null;
  call.on('ringing', () => on({ state: 'ringing', sid: sid() }));
  call.on('accept', () => on({ state: 'answered', sid: sid() }));
  call.on('disconnect', () => on({ state: 'ended', sid: sid() }));
  call.on('cancel', () => on({ state: 'ended', sid: sid() }));
  call.on('reject', () => on({ state: 'ended', sid: sid() }));
  call.on('error', (e: { message?: string; code?: number }) => on({
    state: 'failed',
    sid: sid(),
    // 31005: Twilio hung up before dialing, and only its own error log says why.
    error: `${e.message ?? 'the call failed'}${e.code === 31005 ? '. Settings → Calling → "Check they work" shows why Twilio hung up.' : ''}`,
  }));
  return { hangup: () => call.disconnect(), mute: (m: boolean) => call.mute(m), digits: (d: string) => call.sendDigits(d) };
}

/** A request that never reached the CRM's server says so, rather than the browser's "Failed to fetch". */
const unreachable = (e: Error) => (e instanceof TypeError ? "Can't reach the CRM server. Is its window still open?" : e.message);

/**
 * A 3-way call (shared/phone.ts `outgoing_3way`): your call is in the room as soon as Twilio picks it up, so its own
 * "accept" isn't the lead answering. The server calls the lead into the room, and the lead's call, checked every
 * second, says ringing, answered and how it ended. When the lead hangs up and nobody you added is still on, your call
 * ends too. With the old 1-to-1 Bin still on the TwiML App, the call goes on as a 1-to-1 call and says so.
 */
function inRoom(call: TwilioCall, dialId: string, on: (e: LineEvent) => void, opts: DialOpts): Line {
  const base = `/phone/dials/${dialId}`;
  let poll: ReturnType<typeof setInterval> | null = null;
  let over = false;
  let rang = false;
  let answered = false;
  const stop = () => { if (poll) clearInterval(poll); poll = null; };
  const finish = (e: LineEvent) => {
    if (over) return;
    over = true;
    stop();
    on(e);
  };
  const look = (r: RoomStatus) => {
    opts.onRoom(r);
    const lead = r.lead;
    if (!lead || over) return;
    if (!rang && (lead.status === 'ringing' || lead.status === 'in-progress')) { rang = true; on({ state: 'ringing' }); }
    if (!answered && lead.status === 'in-progress') { answered = true; on({ state: 'answered' }); }
    if (legDone(lead.status) && !r.others.some((o) => !legDone(o.status))) {
      finish({ state: 'ended', cause: lead.status });
      call.disconnect();
    }
  };
  const check = () => api.get<RoomStatus>(`${base}/room`).then(look).catch((e: Error) => opts.onProblem(`Couldn't check on the call: ${unreachable(e)}`));
  call.on('accept', () => {
    api.post<{ lead_sid: string | null; problem: string | null }>(`${base}/lead`, { browser_sid: call.parameters?.CallSid ?? '' })
      .then((r) => {
        if (r.problem) {
          // The old Bin dialed the lead itself, and they've answered: a 1-to-1 call from here on.
          opts.onProblem(r.problem);
          answered = true;
          on({ state: 'answered', sid: call.parameters?.CallSid ?? null });
          return;
        }
        poll = setInterval(() => void check(), 1000);
        void check();
      })
      .catch((e: Error) => {
        finish({ state: 'failed', error: `Couldn't call the lead: ${unreachable(e)}` });
        call.disconnect();
      });
  });
  const gone = () => {
    finish({ state: 'ended' });
    // Anyone still in the room, or still being called into it, is hung up too.
    api.post(`${base}/room/end`, {}).catch((e: Error) => opts.onProblem(`Couldn't hang up the others on the call: ${unreachable(e)}`));
  };
  call.on('disconnect', gone);
  call.on('cancel', gone);
  call.on('reject', gone);
  call.on('error', (e: { message?: string }) => finish({ state: 'failed', error: e.message ?? 'the call failed' }));
  const act = (path: string, body: object) => api.post<RoomStatus>(`${base}/room/${path}`, body).then((r) => { opts.onRoom(r); return r; });
  return {
    hangup: () => call.disconnect(),
    mute: (m) => call.mute(m),
    digits: (d) => call.sendDigits(d),
    room: {
      add: (to) => act('add', { to }),
      hold: (sid, hold) => act('hold', { sid, hold }),
      drop: (sid) => act('drop', { sid }),
    },
  };
}

async function twilioBackend(token: Extract<PhoneToken, { provider: 'twilio' }>, onError: (m: string) => void, incoming: (r: Ring) => void): Promise<Backend> {
  const { Device } = await import('@twilio/voice-sdk');
  const device = new Device(token.token, { codecPreferences: ['opus', 'pcmu'] as never, tokenRefreshMs: 60_000 });
  // Twilio chimes when an outgoing call is accepted, which with answerOnBridge is the moment the lead picks up: it
  // plays over their "Hello?". The ringtone for callbacks and the hang-up sound stay on.
  device.audio?.outgoing(false);
  device.on('tokenWillExpire', () => {
    api.post<PhoneToken>('/phone/token', { fresh: false })
      .then((t) => { if (t.provider === 'twilio') device.updateToken(t.token); })
      .catch((e: Error) => onError(`Couldn't renew the Twilio sign-in: ${e.message}`));
  });
  device.on('error', (e: { message?: string }) => onError(`Twilio: ${e.message ?? 'something went wrong'}`));
  // Callbacks: someone calling one of your numbers rings here while the CRM is open.
  device.on('incoming', (call: TwilioCall) => {
    incoming({
      from: call.parameters?.From ?? '',
      accept(on) {
        const line = follow(call, on);
        call.accept();
        const sid = call.parameters?.CallSid;
        return {
          ...line,
          // Ends the caller's side first: hanging up only this end, Twilio would read them your voicemail greeting.
          // If the CRM can't reach Twilio, this end still hangs up.
          hangup() {
            if (!sid) return line.hangup();
            api.post('/phone/incoming/end', { call_sid: sid }).then(() => line.hangup(), () => line.hangup());
          },
        };
      },
      reject: () => call.reject(),
      onGone(f) {
        call.on('cancel', f);
        call.on('disconnect', f);
        call.on('reject', f);
      },
    });
  });
  device.register().catch((e: Error) => onError(`Callbacks won't ring here: ${e.message}`));
  return {
    provider: 'twilio',
    async dial(to, callerId, dialId, on, opts) {
      const call = await device.connect({ params: { To: to, CallerId: callerId ?? '', DialId: dialId } });
      return opts.threeWay ? inRoom(call, dialId, on, opts) : follow(call, on);
    },
    async setInput(id) {
      if (device.audio) await device.audio.setInputDevice(id || 'default');
    },
    async setOutput(id) {
      if (device.audio?.isOutputSelectionSupported) {
        await device.audio.speakerDevices.set(id || 'default');
        await device.audio.ringtoneDevices.set(id || 'default');
      }
    },
    destroy: () => device.destroy(),
  };
}

let snap: PhoneSnapshot = {
  provider: null,
  error: null,
  call: null,
  incoming: null,
  target: null,
  autoDial: null,
  autoOn: false,
  inputs: [],
  outputs: [],
  input: getStored(INPUT_KEY) ?? '',
  output: getStored(OUTPUT_KEY) ?? '',
  outputPickable: typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype,
};
const subs = new Set<() => void>();
function set(patch: Partial<PhoneSnapshot>) {
  snap = { ...snap, ...patch };
  for (const f of subs) f();
}
function setCall(patch: Partial<LiveCall>) {
  if (snap.call) set({ call: { ...snap.call, ...patch } });
}

let backend: Backend | null = null;
let starting: Promise<Backend> | null = null;
let line: Line | null = null;
let ringing: Ring | null = null;
let autoTimer: ReturnType<typeof setTimeout> | null = null;
/** Saved while still on the call: the countdown starts when it ends. */
let autoAfterCall: { leadId: string; seconds: number } | null = null;

function stopCountdown() {
  if (autoTimer) clearTimeout(autoTimer);
  autoTimer = null;
  if (snap.autoDial) set({ autoDial: null });
}

/** The countdown ran out (or Call now): calls the lead it was for, if that's still the lead on screen. */
function autoCall() {
  const due = snap.autoDial;
  stopCountdown();
  if (!due) return;
  // A callback rang or was answered meanwhile: don't call over it. Off, so you call them first and Begin again after.
  if (phone.live() || snap.incoming) return autoOff();
  const t = snap.target;
  if (t?.leadId === due.leadId) t.call();
}

/** The auto-dialer stops: no countdown now, none after the call that's on, and none after the next save. */
function autoOff() {
  stopCountdown();
  autoAfterCall = null;
  if (snap.autoOn) set({ autoOn: false });
}

/** Someone is calling: it rings until you answer or decline (or they give up). Busy on a call: they're turned away. */
function onRing(r: Ring) {
  // Someone calling you beats the next lead, even while you're on a call: the auto-dialer turns off, so there's
  // time to call them back. Begin autodialer starts it again.
  autoOff();
  if (phone.live() || ringing) return r.reject();
  ringing = r;
  const since = Date.now();
  set({ incoming: { from: r.from, leadId: null, name: null, since } });
  r.onGone(() => {
    if (ringing !== r) return;
    ringing = null;
    set({ incoming: null });
  });
  const digits = r.from.replace(/\D/g, '').slice(-10);
  if (digits.length < 10) return;
  api.get<{ rows: { id: string; first_name: string | null; last_name: string | null }[] }>('/leads', { search: digits })
    .then(({ rows }) => {
      const l = rows[0];
      if (l && ringing === r) set({ incoming: { from: r.from, leadId: l.id, name: [l.first_name, l.last_name].filter(Boolean).join(' ') || null, since } });
    })
    .catch((e: Error) => set({ error: `Couldn't look up who's calling: ${e.message}` }));
}

/** Signs the phone in (once; again when the server's provider changed, like your Twilio keys just saved). */
async function ready(want?: PhoneProviderName): Promise<Backend> {
  if (backend && (!want || backend.provider === want)) return backend;
  if (starting && !want) return starting;
  backend?.destroy();
  backend = null;
  starting = (async () => {
    // The first sign-in on this page: any dial left open from before (a reload mid-call) has ended.
    const t = await api.post<PhoneToken>('/phone/token', { fresh: !snap.provider });
    const b = t.provider === 'twilio' ? await twilioBackend(t, (m) => set({ error: m }), onRing) : fakeBackend(onRing);
    if (snap.input) await b.setInput(snap.input).catch(() => set({ input: '' }));
    if (snap.output) await b.setOutput(snap.output).catch(() => set({ output: '' }));
    backend = b;
    set({ provider: b.provider, error: null });
    return b;
  })();
  try {
    return await starting;
  } catch (e) {
    set({ error: `The phone couldn't start: ${(e as Error).message}` });
    throw e;
  } finally {
    starting = null;
  }
}


/** What the server is told for each change on the call. A failure shows on the call bar; the call carries on. */
function report(dialId: string, e: LineEvent) {
  api.post(`/phone/dials/${dialId}/events`, { state: e.state, at: new Date().toISOString(), provider_call_id: e.sid ?? null, error: e.error ?? null })
    .catch((err: Error) => set({ error: `Couldn't note the call's ${e.state} time: ${unreachable(err)}` }));
}

const OFFLINE = 'No internet connection: calls can\'t go through until it\'s back.';
if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => set({ error: OFFLINE }));
  window.addEventListener('online', () => { if (snap.error === OFFLINE) set({ error: null }); });
}

export const phone = {
  subscribe(f: () => void) {
    subs.add(f);
    return () => subs.delete(f);
  },
  get: () => snap,
  /** Gets the phone ready, so the first Call doesn't wait for it. */
  start: () => ready().then(() => phone.loadDevices()).catch(() => undefined),
  live: () => !!snap.call && (snap.call.state === 'connecting' || snap.call.state === 'ringing' || snap.call.state === 'answered'),

  /**
   * Calls a lead's number. A call still on is hung up first, so Call always calls (redial as often as you like).
   * Returns the dial's id, for the call you save after.
   */
  async dial(leadId: string, to: string, fromNumberId: string | null, name: string | null = null): Promise<string> {
    // Calling by hand never turns the auto-dialer on: only Begin autodialer does.
    stopCountdown();
    autoAfterCall = null;
    if (phone.live()) phone.hangup();
    const started = await api.post<DialStarted>('/phone/dials', { lead_id: leadId, to_e164: to, from_number_id: fromNumberId, idempotency_key: newKey() })
      .catch((e: Error) => { throw new Error(unreachable(e)); });
    const b = await ready(started.provider);
    const id = started.dial_id;
    set({ error: null, call: { dialId: id, leadId, name, direction: 'out', to, from: started.from_e164, state: 'connecting', startedAt: Date.now(), answeredAt: null, endedAt: null, muted: false, error: null, byYou: false, cause: null, room: null } });
    const on = (e: LineEvent) => {
      if (snap.call?.dialId !== id) return report(id, e);
      if (e.state === 'ringing') setCall({ state: 'ringing' });
      else if (e.state === 'answered') setCall({ state: 'answered', answeredAt: Date.now() });
      else if (snap.call.state !== 'ended' && snap.call.state !== 'failed') {
        setCall({ state: e.state, endedAt: Date.now(), error: e.error ?? null, cause: e.cause ?? null });
        const after = autoAfterCall;
        autoAfterCall = null;
        if (after && snap.target?.leadId === after.leadId) phone.countdown(after.leadId, after.seconds);
      }
      report(id, e);
    };
    try {
      line = await b.dial(to, started.from_e164, id, on, {
        threeWay: !!started.three_way,
        onRoom: (room) => { if (snap.call?.dialId === id) setCall({ room }); },
        onProblem: (m) => set({ error: m }),
      });
    } catch (e) {
      on({ state: 'failed', error: (e as Error).message });
      throw e;
    }
    return id;
  },

  hangup() {
    if (phone.live()) setCall({ byYou: true });
    line?.hangup();
    line = null;
  },

  /** A 3-way call is on: Add a caller, Hold and Drop work. */
  threeWay: () => phone.live() && !!line?.room,

  /** 3-way: calls someone into the call. A number as typed: 10 digits, or + and the country code. */
  async addCaller(number: string) {
    const digits = number.replace(/[^\d+]/g, '');
    const to = /^\+\d{8,15}$/.test(digits) ? digits : /^1?\d{10}$/.test(digits) ? `+1${digits.slice(-10)}` : null;
    if (!to) throw new Error('type a 10-digit number');
    if (!line?.room) throw new Error('3-way calls are off (Settings → Calling)');
    const id = snap.call?.dialId;
    const room = await line.room.add(to);
    if (snap.call?.dialId === id) setCall({ room });
  },

  /** 3-way: puts the lead, or someone you added, on hold or back. */
  async hold(sid: string, on: boolean) {
    const id = snap.call?.dialId;
    const room = line?.room && await line.room.hold(sid, on);
    if (room && snap.call?.dialId === id) setCall({ room });
  },

  /** 3-way: hangs up on someone you added. The lead stays on. */
  async drop(sid: string) {
    const id = snap.call?.dialId;
    const room = line?.room && await line.room.drop(sid);
    if (room && snap.call?.dialId === id) setCall({ room });
  },

  /** Keypad tones on the call that's on. */
  digits(d: string) {
    if (snap.call?.state === 'answered') line?.digits(d);
  },

  /** The Calling screen says which lead the call bar's Call button calls (null when it shows none). */
  setTarget(target: CallTarget | null) {
    set({ target });
    // Moved to another lead (or off the Calling screen): the countdown was for the one before.
    if (snap.autoDial && snap.autoDial.leadId !== target?.leadId) stopCountdown();
  },

  /**
   * The auto-dialer: calls this lead (the Call button's, once it's on screen) after `seconds`, unless you pause first.
   * Does nothing unless you pressed Begin autodialer, or while a call is ringing in.
   */
  countdown(leadId: string, seconds: number) {
    stopCountdown();
    autoAfterCall = null;
    if (seconds <= 0 || !snap.autoOn || snap.incoming) return;
    if (phone.live()) {
      if (snap.call?.direction === 'out') autoAfterCall = { leadId, seconds };
      return;
    }
    set({ autoDial: { leadId, at: Date.now() + seconds * 1000 } });
    autoTimer = setTimeout(autoCall, seconds * 1000);
  },

  /** Call now: the lead the countdown is for, without waiting. */
  callNow: () => autoCall(),

  /** Begin autodialer: calls the lead on screen now, and the next one after each save or skip. */
  beginAuto() {
    set({ autoOn: true });
    const t = snap.target;
    if (t && !phone.live() && !snap.incoming) t.call();
  },

  /** Stop autodialer: nothing is called on its own until you press Begin again. */
  stopAuto: () => autoOff(),

  /** The Begin / Stop key. */
  toggleAuto() {
    if (snap.autoOn) phone.stopAuto();
    else phone.beginAuto();
  },

  /** Closes the message on the call bar. */
  clearError() {
    set({ error: null });
  },

  /** Answers the call ringing in. Returns its lead, if one has the number, to open it. */
  answer(): string | null {
    const r = ringing;
    const who = snap.incoming;
    if (!r || !who) return null;
    ringing = null;
    if (phone.live()) phone.hangup();
    const at = Date.now();
    set({ incoming: null, error: null, call: { dialId: null, leadId: who.leadId, name: who.name, direction: 'in', to: who.from, from: null, state: 'answered', startedAt: at, answeredAt: at, endedAt: null, muted: false, error: null, byYou: false, cause: null, room: null } });
    line = r.accept((e) => {
      if (snap.call?.direction !== 'in' || snap.call.startedAt !== at) return;
      if ((e.state === 'ended' || e.state === 'failed') && snap.call?.state === 'answered') setCall({ state: e.state, endedAt: Date.now(), error: e.error ?? null });
    });
    return who.leadId;
  },

  decline() {
    ringing?.reject();
    ringing = null;
    set({ incoming: null });
  },

  /** The practice phone: rings as if this number called you back. */
  practiceRing(from: string) {
    backend?.practiceRing?.(from);
  },

  toggleMute() {
    if (!snap.call || !phone.live()) return;
    const m = !snap.call.muted;
    line?.mute(m);
    setCall({ muted: m });
  },

  /** Lists the mics and speakers. Their names show once the microphone is allowed. */
  async loadDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const all = await navigator.mediaDevices.enumerateDevices();
    const pick = (kind: MediaDeviceKind) => all.filter((d) => d.kind === kind && d.deviceId).map((d, i) => ({ id: d.deviceId, label: d.label || `${kind === 'audioinput' ? 'Microphone' : 'Speaker'} ${i + 1}` }));
    set({ inputs: pick('audioinput'), outputs: pick('audiooutput') });
  },

  /** Asks for the microphone once (so the call doesn't stop to ask), then lists the devices with their names. */
  async allowMic() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const t of s.getTracks()) t.stop();
      set({ error: null });
    } catch (e) {
      set({ error: `The microphone wasn't allowed: ${(e as Error).message}` });
    }
    await phone.loadDevices();
  },

  async setInput(id: string) {
    setStored(INPUT_KEY, id || null);
    set({ input: id });
    await backend?.setInput(id).catch((e: Error) => set({ error: `Couldn't use that microphone: ${e.message}` }));
  },

  async setOutput(id: string) {
    setStored(OUTPUT_KEY, id || null);
    set({ output: id });
    await backend?.setOutput(id).catch((e: Error) => set({ error: `Couldn't use that speaker: ${e.message}` }));
  },
};

export function usePhone(): PhoneSnapshot {
  return useSyncExternalStore(phone.subscribe, phone.get);
}

