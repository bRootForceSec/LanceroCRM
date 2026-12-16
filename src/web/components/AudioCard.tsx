import { useEffect, useRef, useState } from 'react';
import { phone, usePhone } from '../phone';

// Settings → Audio: the microphone and speaker calls use (the same as the call bar's "Mic and speaker"), and a test
// that plays what the microphone hears back through the speaker a quarter of a second later, with a level meter.

const DELAY_S = 0.25;

export function AudioCard() {
  const p = usePhone();
  const [testing, setTesting] = useState(false);
  const [level, setLevel] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => { void phone.loadDevices(); }, []);
  // Stop the test when you leave the page.
  useEffect(() => () => stop.current?.(), []);

  const start = async (input = p.input, output = p.output) => {
    setProblem(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: input ? { deviceId: { exact: input } } : true });
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const delay = ctx.createDelay(1);
      delay.delayTime.value = DELAY_S;
      const out = ctx.createMediaStreamDestination();
      const meter = ctx.createAnalyser();
      meter.fftSize = 512;
      src.connect(meter);
      src.connect(delay).connect(out);
      // An audio element, so the sound goes to the speaker you picked.
      const audio = new Audio();
      audio.srcObject = out.stream;
      if (output && 'setSinkId' in audio) await (audio as HTMLAudioElement & { setSinkId(id: string): Promise<void> }).setSinkId(output);
      await audio.play();
      const buf = new Uint8Array(meter.fftSize);
      let raf = 0;
      const tick = () => {
        meter.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128) / 128);
        setLevel(peak);
        raf = requestAnimationFrame(tick);
      };
      tick();
      stop.current = () => {
        cancelAnimationFrame(raf);
        audio.pause();
        for (const t of stream.getTracks()) t.stop();
        void ctx.close();
        stop.current = null;
        setLevel(0);
        setTesting(false);
      };
      setTesting(true);
      // Device names only show once the microphone is allowed.
      void phone.loadDevices();
    } catch (e) {
      setProblem(`Couldn't start the test: ${(e as Error).message}`);
    }
  };
  // A new mic or speaker while testing: start again with it.
  const restart = async (input: string, output: string) => {
    const was = !!stop.current;
    stop.current?.();
    if (input !== p.input) await phone.setInput(input);
    if (output !== p.output) await phone.setOutput(output);
    if (was) await start(input, output);
  };

  const named = p.inputs.some((d) => !/^Microphone \d+$/.test(d.label));
  return (
    <div className="card" id="audio">
      <h2>Microphone and speaker</h2>
      <div className="settings-grid">
        <label htmlFor="audio-mic">Microphone</label>
        <span className="row">
          <select id="audio-mic" value={p.input} onChange={(e) => void restart(e.target.value, p.output)}>
            <option value="">Computer's default</option>
            {p.inputs.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
          {!named && <button type="button" className="btn small" onClick={() => void phone.allowMic()}>Show their names</button>}
        </span>
        <label htmlFor="audio-speaker">Speaker</label>
        <span>
          <select id="audio-speaker" value={p.output} disabled={!p.outputPickable} onChange={(e) => void restart(p.input, e.target.value)}>
            <option value="">Computer's default</option>
            {p.outputs.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
          {!p.outputPickable && <span className="help"> This browser always uses the computer's default speaker.</span>}
        </span>
        <label>Test</label>
        <span>
          <span className="row">
            <button type="button" className={`btn ${testing ? 'danger' : 'primary'}`} onClick={() => (testing ? stop.current?.() : void start())}>
              {testing ? 'Stop the test' : 'Test my microphone'}
            </button>
            <span className="mic-meter" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(level * 100)}>
              <span className="fill" style={{ width: `${Math.min(100, Math.round(level * 140))}%` }} />
            </span>
          </span>
          <span className="help">
            Talk: you hear yourself a quarter of a second later through the speaker, and the bar moves with your voice. Wear your headset, or the
            speaker feeds back into the microphone. These are the microphone and speaker your calls use.
          </span>
          {problem && <span className="error">{problem}</span>}
        </span>
      </div>
    </div>
  );
}
