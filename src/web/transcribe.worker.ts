import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import ortMjs from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import ortWasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import { loudEnough, twoSides, type Said } from './callText';

// Writes out voicemails and recorded calls with Whisper, an AI that runs on this computer (transcribe.ts sends the
// sound here). The model is downloaded from Hugging Face the first time and kept by the browser; the sound itself never
// leaves the computer. Runs in a worker so the app doesn't freeze while it works.

/** Whisper's base English model: about 75 MB, a few seconds for a short voicemail. */
export const MODEL = 'Xenova/whisper-base.en';
const RATE = 16_000;

// The runtime's own files come with the app instead of from a CDN (the page's CSP allows only this server for scripts).
env.allowLocalModels = false;
env.useWasmCache = false;
const onnx = env.backends.onnx as { wasm?: { wasmPaths?: unknown; numThreads?: number } };
if (onnx.wasm) {
  onnx.wasm.wasmPaths = { mjs: ortMjs, wasm: ortWasm };
  // Threads need a cross-origin isolated page, which this isn't.
  onnx.wasm.numThreads = 1;
}

let asr: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

/** `audio` is a voicemail, or your side of a recorded call when `lead` (their side) comes too. */
export type ToWorker = { id: string; audio: Float32Array; lead?: Float32Array };
export type FromWorker = { id: string; text: string } | { id: string; error: string } | { id: string; loading: number };

type Out = { text: string; chunks?: { timestamp: [number, number | null]; text: string }[] };

/** One side of a call, as stretches with times; the quiet ones left out. */
async function side(run: AutomaticSpeechRecognitionPipeline, audio: Float32Array): Promise<Said[]> {
  const out = (await run(audio, { chunk_length_s: 30, stride_length_s: 5, return_timestamps: true })) as Out | Out[];
  const chunks = (Array.isArray(out) ? out : [out]).flatMap((o) => o.chunks ?? []);
  const end = audio.length / RATE;
  return chunks
    .map((c) => ({ from: c.timestamp[0], to: c.timestamp[1] ?? end, text: c.text }))
    .filter((s) => loudEnough(audio, RATE, s.from, s.to));
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const { id, audio, lead } = e.data;
  const say = (m: FromWorker) => (self as unknown as Worker).postMessage(m);
  try {
    asr ??= pipeline('automatic-speech-recognition', MODEL, {
      progress_callback: (p: { status: string; progress?: number }) => {
        if (p.status === 'progress' && p.progress != null) say({ id, loading: Math.round(p.progress) });
      },
    }) as Promise<AutomaticSpeechRecognitionPipeline>;
    const run = await asr;
    if (lead) {
      say({ id, text: twoSides(await side(run, audio), await side(run, lead)) });
      return;
    }
    const out = await run(audio, { chunk_length_s: 30, stride_length_s: 5 });
    const text = (Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text).trim();
    say({ id, text });
  } catch (err) {
    asr = null;
    say({ id, error: (err as Error).message || 'the AI could not write it out' });
  }
};
