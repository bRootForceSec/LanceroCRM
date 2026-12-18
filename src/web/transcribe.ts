import { useEffect, useSyncExternalStore } from 'react';
import { api } from './api';
import type { FromWorker, ToWorker } from './transcribe.worker';

// Writes out voicemails and recorded calls on this computer (transcribe.worker.ts), one at a time, and saves the text
// with them so it's only done once. One shown without its text asks for it (`useTranscript`). A recorded call has you
// on the left and the lead on the right, so its text says who said what.

/** A voicemail (a call in's id) or a call recorded here (a dial's id). */
export type Heard = 'voicemail' | 'call';
const where = (kind: Heard, id: string) =>
  kind === 'call' ? { audio: `/phone/dials/${id}/recording`, text: `/phone/dials/${id}/transcript` } : { audio: `/phone/calls-in/${id}/audio`, text: `/phone/calls-in/${id}/transcript` };
const keyOf = (kind: Heard, id: string) => `${kind}:${id}`;

export type Transcript =
  | { state: 'idle' | 'queued' | 'working' }
  | { state: 'loading'; percent: number }
  | { state: 'done'; text: string }
  | { state: 'failed'; error: string };

const states = new Map<string, Transcript>();
const listeners = new Set<() => void>();
const queue: { kind: Heard; id: string }[] = [];
let worker: Worker | null = null;
let busy = false;

function set(id: string, t: Transcript) {
  states.set(id, t);
  for (const l of listeners) l();
}

/** The sound as Whisper wants it: each channel at 16,000 samples a second. */
async function decode(bytes: ArrayBuffer): Promise<Float32Array[]> {
  const ctx = new AudioContext({ sampleRate: 16_000 });
  try {
    const b = await ctx.decodeAudioData(bytes);
    return Array.from({ length: b.numberOfChannels }, (_, i) => b.getChannelData(i));
  } finally {
    void ctx.close();
  }
}

function ask(id: string, audio: Float32Array, lead?: Float32Array): Promise<string> {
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
    // Copied, not handed over: a call's two channels may share one buffer.
    w.postMessage({ id, audio, lead } satisfies ToWorker);
  });
}

async function next() {
  if (busy) return;
  const job = queue.shift();
  if (!job) return;
  const id = keyOf(job.kind, job.id);
  const at = where(job.kind, job.id);
  busy = true;
  set(id, { state: 'working' });
  try {
    const [audio, lead] = await decode(await api.bytes(at.audio));
    if (!audio) throw new Error('the recording has no sound in it');
    const text = (await ask(id, audio, job.kind === 'call' ? lead : undefined)) || '(nothing said)';
    await api.put(at.text, { text });
    set(id, { state: 'done', text });
  } catch (e) {
    set(id, { state: 'failed', error: (e as Error).message });
  } finally {
    busy = false;
    void next();
  }
}

/** Writes out a voicemail or recorded call, unless it's already done or on its way. `again` retries one that failed. */
export function writeOut(id: string, again = false, kind: Heard = 'voicemail') {
  const key = keyOf(kind, id);
  const s = states.get(key)?.state;
  if (s && s !== 'idle' && !(again && s === 'failed')) return;
  queue.push({ kind, id });
  set(key, { state: 'queued' });
  void next();
}

/** A voicemail's or recorded call's text: the saved one, or the AI writing it out now. */
export function useTranscript(id: string, saved: string | null, on: boolean, kind: Heard = 'voicemail'): Transcript {
  const key = keyOf(kind, id);
  const t = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => { listeners.delete(l); };
    },
    () => states.get(key),
  );
  useEffect(() => {
    if (on && !saved) writeOut(id, false, kind);
  }, [id, saved, on, kind]);
  if (saved) return { state: 'done', text: saved };
  return t ?? { state: 'idle' };
}
