import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers';
import ortMjs from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import ortWasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';

// Writes out voicemails with Whisper, an AI that runs on this computer (transcribe.ts sends the sound here). The model
// is downloaded from Hugging Face the first time and kept by the browser; the voicemail itself never leaves the
// computer. Runs in a worker so the app doesn't freeze while it works.

/** Whisper's base English model: about 75 MB, a few seconds for a short voicemail. */
export const MODEL = 'Xenova/whisper-base.en';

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

export type ToWorker = { id: string; audio: Float32Array };
export type FromWorker = { id: string; text: string } | { id: string; error: string } | { id: string; loading: number };

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const { id, audio } = e.data;
  const say = (m: FromWorker) => (self as unknown as Worker).postMessage(m);
  try {
    asr ??= pipeline('automatic-speech-recognition', MODEL, {
      progress_callback: (p: { status: string; progress?: number }) => {
        if (p.status === 'progress' && p.progress != null) say({ id, loading: Math.round(p.progress) });
      },
    }) as Promise<AutomaticSpeechRecognitionPipeline>;
    const run = await asr;
    const out = await run(audio, { chunk_length_s: 30, stride_length_s: 5 });
    const text = (Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text).trim();
    say({ id, text });
  } catch (err) {
    asr = null;
    say({ id, error: (err as Error).message || 'the AI could not write it out' });
  }
};
