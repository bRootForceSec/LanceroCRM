import { useSyncExternalStore } from 'react';
import { notify } from './notifications';
import { api, fmtPhone, newKey } from './api';
import { getStored, setStored } from './storage';
import { writeOut } from './transcribe';
import { INCOMING_RING_SECONDS, legDone, type DialStarted, type DialState, type LegStatus, type PhoneProviderName, type PhoneToken, type RoomStatus, type BlockedNumber } from '../shared/phone';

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
  incoming: { from: string; leadId: string | null; name: string | null; since: number; to?: string | null } | null;
  /** The lead the Call button calls, while the Calling screen shows one. */
  target: CallTarget | null;
  /** A call you placed during the cooldown after the last one: it goes out by itself at `until` (see CALL_COOLDOWN). */
  waiting: { leadId: string; name: string | null; to: string; until: number } | null;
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
  /** Your microphone and the lead's sound, for recording the call (Twilio only). */
  streams?(): { mine: MediaStream | null; theirs: MediaStream | null };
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
  /** Twilio's id for this leg, to look up which of your numbers they called. */
  callSid?: string;
  accept(on: (e: LineEvent) => void): Line;
  reject(): void;
  /** The caller gave up (or the call was taken elsewhere) before you answered. */
  onGone(f: () => void): void;
  /** True once the call is over, even if no event said so. */
  closed?(): boolean;
  /** Stops it ringing here without turning them away (which would send them to voicemail). */
  ignore?(): void;
}

interface Backend {
  provider: PhoneProviderName;
  dial(to: string, callerId: string | null, dialId: string, on: (e: LineEvent) => void, opts: DialOpts): Promise<Line>;
  /** The practice phone only: rings as if this number called. */
  practiceRing?(from: string): void;
  /** Turns away every call still ringing here, so the ringtone stops (it plays while any is left). */
  dropRings?(): void;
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
  // The lead's phone company sends its ringing sound only sometimes ("early media"); when it doesn't, ring here.
  let quiet: (() => void) | null = null;
  const hush = () => { quiet?.(); quiet = null; };
  call.on('ringing', (hasEarlyMedia: boolean) => {
    if (!hasEarlyMedia && !quiet) quiet = ringback();
    on({ state: 'ringing', sid: sid() });
  });
  // Their ringing sometimes arrives after all: once sound comes down the line, our tone stops.
  call.on('volume', (_mine: number, theirs: number) => { if (quiet && theirs > 0.02) hush(); });
  call.on('accept', () => { hush(); on({ state: 'answered', sid: sid() }); });
  call.on('disconnect', () => { hush(); on({ state: 'ended', sid: sid() }); });
  call.on('cancel', () => { hush(); on({ state: 'ended', sid: sid() }); });
  call.on('reject', () => { hush(); on({ state: 'ended', sid: sid() }); });
  call.on('error', (e: { message?: string; code?: number }) => { hush(); on({
    state: 'failed',
    sid: sid(),
    // 31005: Twilio hung up before dialing, and only its own error log says why.
    error: `${e.message ?? 'the call failed'}${e.code === 31005 ? '. Settings → Calling → "Check they work" shows why Twilio hung up.' : ''}`,
  }); });
  // A call that's already gone (they hung up as you answered) sends no more events: hanging up ends it here.
  const hangup = () => { if (call.status() === 'closed') { hush(); on({ state: 'ended', sid: sid() }); } else call.disconnect(); };
  return { hangup, mute: (m: boolean) => call.mute(m), digits: (d: string) => call.sendDigits(d), streams: () => streamsOf(call) };
}

const streamsOf = (call: TwilioCall) => ({ mine: call.getLocalStream() ?? null, theirs: call.getRemoteStream() ?? null });

/**
 * Records a call on this computer (Settings → Calling, "Record calls"): you on the left, the lead on the right, so the
 * AI can tell who said what. Nothing is recorded on Twilio. Null when the browser can't record or the call has no sound.
 */
function startRecording(s: ReturnType<Line['streams'] & {}> | undefined): { stop(): Promise<{ audio: Blob; seconds: number }> } | null {
  if (!s?.mine || !s.theirs || typeof MediaRecorder === 'undefined') return null;
  const ctx = new AudioContext();
  void ctx.resume();
  const both = ctx.createChannelMerger(2);
  ctx.createMediaStreamSource(s.mine).connect(both, 0, 0);
  ctx.createMediaStreamSource(s.theirs).connect(both, 0, 1);
  const out = ctx.createMediaStreamDestination();
  both.connect(out);
  const type = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : undefined;
  const rec = new MediaRecorder(out.stream, { mimeType: type, audioBitsPerSecond: 32_000 });
  const parts: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  rec.start(1000);
  const t0 = Date.now();
  return {
    stop: () => new Promise((resolve) => {
      rec.onstop = () => {
        void ctx.close();
        resolve({ audio: new Blob(parts, { type: 'audio/webm' }), seconds: (Date.now() - t0) / 1000 });
      };
      if (rec.state === 'inactive') rec.onstop(new Event('stop'));
      else rec.stop();
    }),
  };
}

/** Sends a recorded call to the CRM and has the AI write it out. A failure is said; the call itself is fine. */
async function keepRecording(dialId: string, r: { stop(): Promise<{ audio: Blob; seconds: number }> }, who: string) {
  try {
    const { audio, seconds } = await r.stop();
    if (seconds < 1 || !audio.size) return;
    await api.upload(`/phone/dials/${dialId}/recording`, new File([audio], `${dialId}.webm`), 'application/octet-stream', { 'x-seconds': String(Math.round(seconds)) });
    writeOut(dialId, false, 'call');
  } catch (e) {
    notify(`Couldn't save the recording of your call with ${who}: ${unreachable(e as Error)}`, 'call');
  }
}

/** A request that never reached the CRM's server says so, rather than the browser's "Failed to fetch". */
const unreachable = (e: Error) => (e instanceof TypeError ? "Can't reach the CRM server. Is its window still open?" : e.message);

/**
 * A US ringing tone (440 + 480 Hz, 2 s on, 4 s off) on the speaker you picked, until the returned stop is called. In a
 * 3-way room you'd hear nothing while the lead's phone rings: the room is quiet and the lead isn't in it yet.
 */
function ringback(): () => void {
  if (typeof AudioContext === 'undefined') return () => {};
  const ctx = new AudioContext();
  const sink = snap.output;
  if (sink && 'setSinkId' in ctx) void (ctx as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(sink).catch(() => undefined); // the default speaker still rings
  const gain = ctx.createGain();
  gain.gain.value = 0;
  gain.connect(ctx.destination);
  for (const f of [440, 480]) {
    const o = ctx.createOscillator();
    o.frequency.value = f;
    o.connect(gain);
    o.start();
  }
  const t0 = ctx.currentTime + 0.05;
  for (let i = 0; i < 40; i++) {
    gain.gain.setValueAtTime(0.06, t0 + i * 6);
    gain.gain.setValueAtTime(0, t0 + i * 6 + 2);
  }
  return () => void ctx.close();
}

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
  let quiet: (() => void) | null = null;
  const hush = () => { quiet?.(); quiet = null; };
  const stop = () => { if (poll) clearInterval(poll); poll = null; hush(); };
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
    if (!rang && (lead.status === 'ringing' || lead.status === 'in-progress')) {
      rang = true;
      on({ state: 'ringing' });
      if (lead.status === 'ringing') quiet = ringback();
    }
    if (!answered && lead.status === 'in-progress') { answered = true; hush(); on({ state: 'answered' }); }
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
    streams: () => streamsOf(call),
    room: {
      add: (to) => act('add', { to }),
      hold: (sid, hold) => act('hold', { sid, hold }),
      drop: (sid) => act('drop', { sid }),
    },
  };
}

/** Twilio's errors for a sign-in it won't take: invalid, expired, not valid yet, or its signature. */
const TOKEN_ERRORS = new Set([20101, 20104, 20105, 20107, 31202, 31204, 31205, 31206, 31207]);

async function twilioBackend(token: Extract<PhoneToken, { provider: 'twilio' }>, onError: (m: string | null) => void, incoming: (r: Ring) => void): Promise<Backend> {
  const { Device } = await import('@twilio/voice-sdk');
  const device = new Device(token.token, { codecPreferences: ['opus', 'pcmu'] as never, tokenRefreshMs: 60_000 });
  // Twilio chimes when an outgoing call is accepted, which with answerOnBridge is the moment the lead picks up: it
  // plays over their "Hello?". The ringtone for callbacks and the hang-up sound stay on.
  device.audio?.outgoing(false);
  let expiresAt = Date.parse(token.expires_at);
  let renewing: Promise<void> | null = null;
  const renew = () => renewing ??= api.post<PhoneToken>('/phone/token', { fresh: false })
    .then((t) => { if (t.provider === 'twilio') { device.updateToken(t.token); expiresAt = Date.parse(t.expires_at); } })
    .finally(() => { renewing = null; });
  // The timer for this doesn't run while a Mac sleeps, so a dial after waking renews it too (below).
  device.on('tokenWillExpire', () => void renew().catch((e: Error) => onError(`Couldn't renew the Twilio sign-in: ${e.message}`)));
  device.on('error', (e: { message?: string; code?: number }) => {
    // Twilio turned the sign-in down (ran out, or not valid yet): get a new one rather than leave calls failing.
    if (e.code && TOKEN_ERRORS.has(e.code)) {
      renew().then(() => onError(null), (err: Error) => onError(`Twilio's sign-in ran out and couldn't be renewed: ${err.message}`));
      return;
    }
    onError(`Twilio: ${e.message ?? 'something went wrong'}`);
  });
  // Callbacks: someone calling one of your numbers rings here while the CRM is open.
  device.on('incoming', (call: TwilioCall) => {
    incoming({
      from: call.parameters?.From ?? '',
      callSid: call.parameters?.CallSid,
      accept(on) {
        const line = follow(call, on);
        // They hung up just as you answered: accept does nothing and no event comes, so end it now.
        if (call.status() === 'closed') queueMicrotask(() => on({ state: 'ended', sid: call.parameters?.CallSid ?? null }));
        else call.accept();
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
      closed: () => call.status() === 'closed',
      ignore: () => call.ignore(),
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
      if (Date.now() > expiresAt - 2 * 60_000) await renew();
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
    // A ring whose "they hung up" never came stays pending, and the ringtone plays on until every one is gone.
    dropRings: () => { for (const c of device.calls.filter((c) => c.status() === 'pending')) c.reject(); },
    destroy: () => device.destroy(),
  };
}

let snap: PhoneSnapshot = {
  provider: null,
  error: null,
  call: null,
  incoming: null,
  target: null,
  waiting: null,
  inputs: [],
  outputs: [],
  input: getStored(INPUT_KEY) ?? '',
  output: getStored(OUTPUT_KEY) ?? '',
  outputPickable: typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype,
};
const subs = new Set<() => void>();
function set(patch: Partial<PhoneSnapshot>) {
  // A phone problem goes in the notifications too: the call bar has room for one line of it.
  if (patch.error && patch.error !== snap.error) notify(patch.error, 'call');
  const was = isLive(snap.call);
  snap = { ...snap, ...patch };
  // However a call ends (you, them, it never went through, a call in), the cooldown starts.
  if (was && !isLive(snap.call)) startCooldown();
  for (const f of subs) f();
}
const isLive = (c: LiveCall | null) => !!c && (c.state === 'connecting' || c.state === 'ringing' || c.state === 'answered');
function setCall(patch: Partial<LiveCall>) {
  if (snap.call) set({ call: { ...snap.call, ...patch } });
}

/**
 * The cooldown (Settings → Calling, on unless you turn it off): after every call, a silent wait of 5 to 6 seconds, a
 * new length each time, before the next call goes out. A call placed in it waits, with a countdown on the call bar.
 */
export const CALL_COOLDOWN = { minMs: 5000, maxMs: 6000 };
let cooldownOn = true;
/** When the cooldown after the last call is over (0: none yet). */
let cooldownUntil = 0;
function startCooldown() {
  if (!cooldownOn || Date.now() < cooldownUntil) return;
  cooldownUntil = Date.now() + CALL_COOLDOWN.minMs + Math.random() * (CALL_COOLDOWN.maxMs - CALL_COOLDOWN.minMs);
}
/** Counts the calls placed in a cooldown: only the latest one goes out. */
let waitSeq = 0;
/** Wakes the call waiting now (it was called off, or another took its place). */
let wake: (() => void) | null = null;
/**
 * Waits out the cooldown for a call. False: it was called off (Hang up, Cancel, a call ringing in, or a newer Call),
 * so it doesn't go out.
 */
async function waitOut(leadId: string, name: string | null, to: string): Promise<boolean> {
  const mine = ++waitSeq;
  wake?.();
  while (cooldownOn && Date.now() < cooldownUntil) {
    set({ waiting: { leadId, name, to, until: cooldownUntil } });
    await new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); if (wake === done) wake = null; resolve(); };
      const t = setTimeout(done, cooldownUntil - Date.now());
      wake = done;
    });
    if (mine !== waitSeq) return false;
  }
  if (snap.waiting) set({ waiting: null });
  return true;
}
function cancelWait() {
  if (!snap.waiting) return;
  waitSeq++;
  wake?.();
  set({ waiting: null });
}

let backend: Backend | null = null;
let starting: Promise<Backend> | null = null;
let line: Line | null = null;
/** The dial you hung up before its line was ready: hung up as soon as it is. */
let cancelled: string | null = null;
/** How long Hang up waits for the phone to say the call ended before the call bar ends it anyway. */
const HANGUP_WAIT_MS = 3000;
let ringing: Ring | null = null;
/** Numbers you blocked: hung up on before they ring. Read when the phone signs in, and kept up by block / unblock. */
let blocked = new Set<string>();
const loadBlocked = () => api.get<BlockedNumber[]>('/phone/blocked')
  .then((l) => { blocked = new Set(l.map((b) => b.e164)); })
  .catch((e: Error) => notify(`Couldn't load your blocked numbers: ${e.message}`, 'call'));
/** A blocked caller: quiet here, and Twilio ends their call, so they don't get your voicemail either. */
function turnAway(r: Ring) {
  r.ignore?.();
  if (!r.callSid) return r.reject();
  api.post('/phone/incoming/end', { call_sid: r.callSid })
    .catch((e: Error) => notify(`Couldn't hang up on a blocked caller (${fmtPhone(r.from)}): ${e.message}`, 'call'));
}
/** Someone is calling: it rings until you answer or decline (or they give up). Busy on a call: they're turned away. */
function onRing(r: Ring) {
  if (blocked.has(r.from)) return turnAway(r);
  if (phone.live() || ringing) return r.reject();
  // Someone calling back beats the call waiting to go out: it's called off, and they ring.
  cancelWait();
  ringing = r;
  const since = Date.now();
  set({ incoming: { from: r.from, leadId: null, name: null, since } });
  // Which of your numbers they called (Twilio says so only on the caller's side of the call).
  if (r.callSid) {
    api.get<{ to_e164: string | null }>('/phone/incoming/to', { call_sid: r.callSid })
      .then(({ to_e164 }) => { if (ringing === r && snap.incoming) set({ incoming: { ...snap.incoming, to: to_e164 } }); })
      .catch((e: Error) => notify(`Couldn't tell which of your numbers they called: ${e.message}`, 'call'));
  }
  const gone = () => {
    clearInterval(watch);
    if (ringing !== r) return;
    ringing = null;
    set({ incoming: null });
    backend?.dropRings?.();
  };
  r.onGone(gone);
  // Twilio's "they hung up" can go missing (its connection blipped), which left the bar ringing on a dead call: so also
  // check the call each second, and stop once the Bin has sent them to voicemail.
  const watch = setInterval(() => {
    if (ringing !== r || r.closed?.() || Date.now() - since > (INCOMING_RING_SECONDS + 3) * 1000) gone();
  }, 1000);
  const digits = r.from.replace(/\D/g, '').slice(-10);
  if (digits.length < 10) return;
  api.get<{ rows: { id: string; first_name: string | null; last_name: string | null }[] }>('/leads', { search: digits })
    .then(({ rows }) => {
      const l = rows[0];
      if (l && ringing === r && snap.incoming) set({ incoming: { ...snap.incoming, leadId: l.id, name: [l.first_name, l.last_name].filter(Boolean).join(' ') || null } });
    })
    .catch((e: Error) => set({ error: `Couldn't look up who's calling: ${e.message}` }));
}

/** Signs the phone in (once; again when the server's provider changed, like your Twilio keys just saved). */
/** New Twilio keys or TwiML App: the phone must sign in again, or it keeps calling through the old account. */
let stale = false;
async function ready(want?: PhoneProviderName): Promise<Backend> {
  if (backend && !stale && (!want || backend.provider === want)) return backend;
  if (starting && !stale) {
    const b = await starting.catch(() => null);
    if (b && !stale && (!want || b.provider === want)) return b;
  }
  stale = false;
  backend?.destroy();
  backend = null;
  starting = (async () => {
    // The first sign-in on this page: any dial left open from before (a reload mid-call) has ended.
    const t = await api.post<PhoneToken>('/phone/token', { fresh: !snap.provider });
    void loadBlocked();
    const b = t.provider === 'twilio' ? await twilioBackend(t, (m) => set({ error: m }), onRing) : fakeBackend(onRing);
    if (snap.input) await b.setInput(snap.input).catch(() => set({ input: '' }));
    if (snap.output) await b.setOutput(snap.output).catch(() => set({ output: '' }));
    // Two sign-ins at once (the page starting the phone while Call asks for another): only the last one stays.
    (backend as Backend | null)?.destroy();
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

/** Ends a call on the call bar (and tells the server) when the phone itself never said it ended. */
function endHere(c: LiveCall, why: string) {
  set({ call: { ...c, ...snap.call, state: 'ended', endedAt: Date.now(), byYou: true, error: why } });
  if (c.dialId) report(c.dialId, { state: 'ended', error: why });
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
  /** Signs in again with the saved keys (a call that's on carries on; it happens after it). */
  restart() {
    stale = true;
    if (!phone.live()) void phone.start();
  },
  live: () => isLive(snap.call),
  /** Turns the cooldown between calls on or off (Settings → Calling, `call_cooldown`). */
  setCooldown(on: boolean) {
    cooldownOn = on;
    if (!on) { cooldownUntil = 0; wake?.(); }
  },
  /** Calls off the call waiting for the cooldown to end. */
  cancelWait,

  /**
   * Calls a lead's number. A call still on is hung up first, so Call always calls (redial as often as you like).
   * During the cooldown after a call it waits first, and Call again only changes who it calls.
   * Returns the dial's id, for the call you save after, or null when the waiting call was called off.
   */
  async dial(leadId: string, to: string, fromNumberId: string | null, name: string | null = null): Promise<string | null> {
    if (phone.live()) phone.hangup();
    const cooling = cooldownOn && Date.now() < cooldownUntil;
    if (!(await waitOut(leadId, name, to))) return null;
    // A call came in and you answered it while this one waited: that call stays, this one doesn't go out.
    if (cooling && phone.live()) return null;
    const started = await api.post<DialStarted>('/phone/dials', { lead_id: leadId, to_e164: to, from_number_id: fromNumberId, idempotency_key: newKey() })
      .catch((e: Error) => { throw new Error(unreachable(e)); });
    const b = await ready(started.provider);
    const id = started.dial_id;
    set({ error: null, call: { dialId: id, leadId, name, direction: 'out', to, from: started.from_e164, state: 'connecting', startedAt: Date.now(), answeredAt: null, endedAt: null, muted: false, error: null, byYou: false, cause: null, room: null } });
    // Recording (Settings → Calling, "Record calls"): from when the lead answers until the call ends.
    let mine: Line | null = null;
    let rec: ReturnType<typeof startRecording> = null;
    const on = (e: LineEvent) => {
      if (started.record && e.state === 'answered' && !rec) rec = startRecording(mine?.streams?.());
      if (rec && (e.state === 'ended' || e.state === 'failed')) {
        void keepRecording(id, rec, name ?? fmtPhone(to));
        rec = null;
      }
      if (snap.call?.dialId !== id) return report(id, e);
      if (e.state === 'ringing') setCall({ state: 'ringing' });
      else if (e.state === 'answered') setCall({ state: 'answered', answeredAt: Date.now() });
      else if (snap.call.state !== 'ended' && snap.call.state !== 'failed') {
        const quick = !snap.call.answeredAt && !snap.call.byYou && Date.now() - snap.call.startedAt < 10_000;
        setCall({ state: e.state, endedAt: Date.now(), error: e.error ?? null, cause: e.cause ?? null });
        // Ended at once, nobody answered: ask Twilio how the lead's side ended, to say why in words, not "31005".
        if (quick && e.sid) {
          const from = started.from_e164;
          setTimeout(() => {
            api.get<{ lead_status: string | null; seconds: number | null; error_code: string | null }>('/phone/why-ended', { call_sid: e.sid! })
              .then((w) => {
                if (w.error_code === '10004') {
                  const why = "Twilio's call limit reached (error 10004): your account can't have more calls going at once. In Twilio, submit a Business Primary Customer Profile (Trust Hub → Customer Profiles), upgrade if it's a trial, or ask Twilio Support to raise the limit.";
                  if (snap.call?.dialId === id) setCall({ state: 'failed', error: why });
                  notify(why, 'call', leadId);
                  return;
                }
                if (w.lead_status !== 'busy' && w.lead_status !== 'failed') {
                  if (e.state === 'failed') notify(`Call to ${name ?? to} didn't go through: ${e.error ?? 'the call failed'}`, 'call', leadId);
                  return;
                }
                // Twilio: "busy" is a busy line or a refusal; "failed" is a number the phone company can't connect (not in service).
                const why = w.lead_status === 'failed'
                  ? `${fmtPhone(to) || 'This number'} couldn't be reached: the phone company says it's not in service or can't be connected. If you heard "not in service", mark it Bad number.`
                  : `${name ?? fmtPhone(to)}'s line was busy, or their phone company refused calls from ${fmtPhone(from) || 'this number'} (new or flagged numbers get blocked). Try another number.`;
                if (snap.call?.dialId === id) setCall({ state: 'failed', error: why });
                notify(`Didn't go through: ${why}`, 'call', leadId);
              })
              .catch(() => { if (e.state === 'failed') notify(`Call to ${name ?? to} didn't go through: ${e.error ?? 'the call failed'}`, 'call', leadId); }); // the plain reason is still noted
          }, 1500);
        } else if (e.state === 'failed') notify(`Call to ${name ?? to} didn't go through: ${e.error ?? 'the call failed'}`, 'call', leadId);
      }
      report(id, e);
    };
    try {
      const l = await b.dial(to, started.from_e164, id, on, {
        threeWay: !!started.three_way,
        onRoom: (room) => { if (snap.call?.dialId === id) setCall({ room }); },
        onProblem: (m) => set({ error: m }),
      });
      mine = l;
      // Hung up (or another call placed) while this one was still connecting: it ends now.
      if (cancelled === id || snap.call?.dialId !== id) l.hangup();
      else line = l;
    } catch (e) {
      on({ state: 'failed', error: (e as Error).message });
      throw e;
    }
    return id;
  },

  /**
   * Hangs up. If the phone doesn't say the call ended within a few seconds (Twilio lost the call, or it never got past
   * connecting), the call bar ends it anyway, so a call can't stay stuck on with nothing to hang up.
   */
  hangup() {
    cancelWait();
    const c = snap.call;
    // The cooldown starts as you hang up, not when Twilio gets round to saying the call ended.
    if (phone.live()) { startCooldown(); setCall({ byYou: true }); }
    if (c?.dialId && !line) cancelled = c.dialId;
    try {
      line?.hangup();
    } catch (e) {
      notify(`Hanging up hit a problem, so the call bar ended the call: ${(e as Error).message}`, 'call');
    }
    line = null;
    // A call in has nothing more to wait for once you hang up, and a dead one would never say it ended.
    if (c?.direction === 'in' && phone.live()) setCall({ state: 'ended', endedAt: Date.now() });
    if (!c || !phone.live()) return;
    setTimeout(() => {
      if (snap.call !== null && snap.call.startedAt === c.startedAt && phone.live()) endHere(c, 'the phone never said the call ended, so the call bar ended it');
    }, HANGUP_WAIT_MS);
  },

  /**
   * Starts the phone again, for when it's stuck (a call that won't hang up, or Twilio errors that don't clear): hangs
   * up whatever it can, ends the call on the call bar, signs in to Twilio again and lists the mics and speakers.
   */
  async reset() {
    if (phone.live()) setCall({ byYou: true });
    const c = snap.call;
    try {
      line?.hangup();
    } catch {
      // The phone is being thrown away next: a line that can't hang up goes with it.
    }
    line = null;
    if (c?.dialId) cancelled = c.dialId;
    ringing?.reject();
    ringing = null;
    if (c && phone.live()) endHere(c, 'the phone was restarted');
    const old = backend;
    backend = null;
    old?.destroy();
    // A sign-in as if the page had just opened: the server ends any dial still open.
    set({ provider: null, error: null, incoming: null });
    await ready();
    await phone.loadDevices();
    notify('The phone was restarted.', 'call');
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
    set({ incoming: null, error: null, call: { dialId: null, leadId: who.leadId, name: who.name, direction: 'in', to: who.from, from: who.to ?? null, state: 'answered', startedAt: at, answeredAt: at, endedAt: null, muted: false, error: null, byYou: false, cause: null, room: null } });
    line = r.accept((e) => {
      if (snap.call?.direction !== 'in' || snap.call.startedAt !== at) return;
      if ((e.state === 'ended' || e.state === 'failed') && snap.call?.state === 'answered') setCall({ state: e.state, endedAt: Date.now(), error: e.error ?? null });
    });
    return who.leadId;
  },

  /** Blocks a number; if it's the one ringing now, hangs up on them. */
  async block(e164: string, note?: string) {
    await api.post('/phone/blocked', { e164, note });
    blocked.add(e164);
    if (ringing && ringing.from === e164) {
      turnAway(ringing);
      ringing = null;
      set({ incoming: null });
    }
  },

  async unblock(e164: string) {
    await api.del(`/phone/blocked/${encodeURIComponent(e164)}`);
    blocked.delete(e164);
  },

  decline() {
    ringing?.reject();
    backend?.dropRings?.();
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

