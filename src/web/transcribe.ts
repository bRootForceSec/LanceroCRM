import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import type { FromWorker, ToWorker } from './transcribe.worker';

// Writes out voicemails on this computer (transcribe.worker.ts), one at a time, and saves the text with the voicemail
// so it's only done once. A voicemail shown without its text asks for it (`useTranscript`).

export type Transcript =
  | { state: 'idle' | 'queued' | 'working' }
  | { state: 'loading'; percent: number }
  | { state: 'done'; text: string }
  | { state: 'failed'; error: string };

const states = new Map<string, Transcript>();
const listeners = new Set<() => void>();
const queue: string[] = [];
let worker: Worker | null = null;
let busy = false;

function set(id: string, t: Transcript) {
  states.set(id, t);
  for (const l of listeners) l();
}

/** The sound as Whisper wants it: one channel at 16,000 samples a second. */
async function decode(bytes: ArrayBuffer): Promise<Float32Array> {
  const ctx = new AudioContext({ sampleRate: 16_000 });
  try {
    return (await ctx.decodeAudioData(bytes)).getChannelData(0);
  } finally {
    void ctx.close();
  }
}

function ask(id: string, audio: Float32Array): Promise<string> {
  worker ??= new Worker(new URL('./transcribe.worker.ts', import.meta.url), { type: 'module' });
  const w = worker;
  return new Promise((resolve, reject) => {
    const on = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.id !== id) return;
      if ('loading' in m) return set(id, { state: 'loading', percent: m.loading });
      w.removeEventListener('message', on);
      if ('text' in m) resolve(m.text);
      else reject(new Error(m.error));
    };
    w.addEventListener('message', on);
    w.postMessage({ id, audio } satisfies ToWorker, [audio.buffer]);
  });
}

async function next() {
  if (busy) return;
  const id = queue.shift();
  if (!id) return;
  busy = true;
  set(id, { state: 'working' });
  try {
    const audio = await decode(await api.bytes(`/phone/calls-in/${id}/audio`));
    const text = (await ask(id, audio)) || '(nothing said)';
    await api.put(`/phone/calls-in/${id}/transcript`, { text });
    set(id, { state: 'done', text });
  } catch (e) {
    set(id, { state: 'failed', error: (e as Error).message });
  } finally {
    busy = false;
    void next();
  }
}

/** Writes out a voicemail, unless it's already done or on its way. `again` retries one that failed. */
export function writeOut(id: string, again = false) {
  const s = states.get(id)?.state;
  if (s && s !== 'idle' && !(again && s === 'failed')) return;
  queue.push(id);
  set(id, { state: 'queued' });
  void next();
}

/** A voicemail's text: the saved one, or the AI writing it out now. */
export function useTranscript(id: string, saved: string | null, on: boolean): Transcript {
  const t = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => { listeners.delete(l); };
    },
    () => states.get(id),
  );
  useEffect(() => {
    if (on && !saved) writeOut(id);
  }, [id, saved, on]);
  if (saved) return { state: 'done', text: saved };
  return t ?? { state: 'idle' };
}
