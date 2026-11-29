import { useSyncExternalStore } from 'react';
import { api, newKey } from './api';
import { getStored, setStored } from './storage';
import type { DialStarted, DialState, PhoneProviderName, PhoneToken } from '../shared/phone';

// The phone on the Calling screen when you call from the computer (Settings → Calling, dial method "computer"). One
// for the whole app, so a call carries on while you move to the next lead. Twilio's calling library does the call; until
// your Twilio keys are saved the fake phone stands in (it "rings" and "answers" with no sound), so the flow works
// before Twilio is set up. Each dial is told to the server (domain/phone.ts), which fills in ring and talk time.

const INPUT_KEY = 'mpcrm.phone.input';
const OUTPUT_KEY = 'mpcrm.phone.output';

export type LiveState = 'connecting' | 'ringing' | 'answered' | 'ended' | 'failed';

export interface LiveCall {
  dialId: string;
  leadId: string;
  to: string;
  from: string | null;
  state: LiveState;
  startedAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  muted: boolean;
  error: string | null;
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
}
type LineEvent = { state: Exclude<DialState, 'requested'>; sid?: string | null; error?: string | null };

interface Backend {
  provider: PhoneProviderName;
  dial(to: string, callerId: string | null, dialId: string, on: (e: LineEvent) => void): Promise<Line>;
  setInput(id: string): Promise<void>;
  setOutput(id: string): Promise<void>;
  destroy(): void;
}

/** Pretends to call: rings at once, "answers" after a few seconds, and stays on until you hang up. */
function fakeBackend(): Backend {
  return {
    provider: 'fake',
    async dial(_to, _from, _id, on) {
      let done = false;
      const t1 = setTimeout(() => !done && on({ state: 'ringing' }), 300);
      const t2 = setTimeout(() => !done && on({ state: 'answered' }), 4_000);
      return {
        hangup() {
          if (done) return;
          done = true;
          clearTimeout(t1);
          clearTimeout(t2);
          on({ state: 'ended' });
        },
        mute() {},
      };
    },
    async setInput() {},
    async setOutput() {},
    destroy() {},
  };
}

async function twilioBackend(token: Extract<PhoneToken, { provider: 'twilio' }>, onError: (m: string) => void): Promise<Backend> {
  const { Device } = await import('@twilio/voice-sdk');
  const device = new Device(token.token, { codecPreferences: ['opus', 'pcmu'] as never, tokenRefreshMs: 60_000 });
  device.on('tokenWillExpire', () => {
    api.post<PhoneToken>('/phone/token', { fresh: false })
      .then((t) => { if (t.provider === 'twilio') device.updateToken(t.token); })
      .catch((e: Error) => onError(`Couldn't renew the Twilio sign-in: ${e.message}`));
  });
  device.on('error', (e: { message?: string }) => onError(`Twilio: ${e.message ?? 'something went wrong'}`));
  return {
    provider: 'twilio',
    async dial(to, callerId, dialId, on) {
      const call = await device.connect({ params: { To: to, CallerId: callerId ?? '', DialId: dialId } });
      const sid = () => call.parameters?.CallSid ?? null;
      call.on('ringing', () => on({ state: 'ringing', sid: sid() }));
      call.on('accept', () => on({ state: 'answered', sid: sid() }));
      call.on('disconnect', () => on({ state: 'ended', sid: sid() }));
      call.on('cancel', () => on({ state: 'ended', sid: sid() }));
      call.on('reject', () => on({ state: 'ended', sid: sid() }));
      call.on('error', (e: { message?: string }) => on({ state: 'failed', sid: sid(), error: e.message ?? 'the call failed' }));
      return { hangup: () => call.disconnect(), mute: (m) => call.mute(m) };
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

/** Signs the phone in (once; again when the server's provider changed, like your Twilio keys just saved). */
async function ready(want?: PhoneProviderName): Promise<Backend> {
  if (backend && (!want || backend.provider === want)) return backend;
  if (starting && !want) return starting;
  backend?.destroy();
  backend = null;
  starting = (async () => {
    // The first sign-in on this page: any dial left open from before (a reload mid-call) has ended.
    const t = await api.post<PhoneToken>('/phone/token', { fresh: !snap.provider });
    const b = t.provider === 'twilio' ? await twilioBackend(t, (m) => set({ error: m })) : fakeBackend();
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

/** What the server is told for each change on the call. A failure shows on the phone bar; the call carries on. */
function report(dialId: string, e: LineEvent) {
  api.post(`/phone/dials/${dialId}/events`, { state: e.state, at: new Date().toISOString(), provider_call_id: e.sid ?? null, error: e.error ?? null })
    .catch((err: Error) => set({ error: `Couldn't note the call's ${e.state} time: ${err.message}` }));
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
  async dial(leadId: string, to: string, fromNumberId: string | null): Promise<string> {
    if (phone.live()) phone.hangup();
    const started = await api.post<DialStarted>('/phone/dials', { lead_id: leadId, to_e164: to, from_number_id: fromNumberId, idempotency_key: newKey() });
    const b = await ready(started.provider);
    const id = started.dial_id;
    set({ error: null, call: { dialId: id, leadId, to, from: started.from_e164, state: 'connecting', startedAt: Date.now(), answeredAt: null, endedAt: null, muted: false, error: null } });
    const on = (e: LineEvent) => {
      if (snap.call?.dialId !== id) return report(id, e);
      if (e.state === 'ringing') setCall({ state: 'ringing' });
      else if (e.state === 'answered') setCall({ state: 'answered', answeredAt: Date.now() });
      else if (snap.call.state !== 'ended' && snap.call.state !== 'failed') setCall({ state: e.state, endedAt: Date.now(), error: e.error ?? null });
      report(id, e);
    };
    try {
      line = await b.dial(to, started.from_e164, id, on);
    } catch (e) {
      on({ state: 'failed', error: (e as Error).message });
      throw e;
    }
    return id;
  },

  hangup() {
    line?.hangup();
    line = null;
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

