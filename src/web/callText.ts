// A recorded call written out as who said what: the recording has you on the left and the lead on the right
// (phone.ts), the AI writes out each side with times (transcribe.worker.ts), and this puts the two together in order.

/** A stretch the AI wrote out: from and to, in seconds into the call. */
export interface Said { from: number; to: number; text: string }

/** Below this loudness a stretch is the line's hiss, not someone talking (the AI makes words up out of quiet). */
const QUIET = 0.008;

/** Someone was talking on this side between `from` and `to` (seconds), not just the line's quiet. */
export function loudEnough(samples: Float32Array, rate: number, from: number, to: number): boolean {
  const a = Math.max(0, Math.floor(from * rate));
  const b = Math.min(samples.length, Math.ceil(to * rate));
  if (b <= a) return false;
  let sum = 0;
  for (let i = a; i < b; i++) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / (b - a)) >= QUIET;
}

/** "You: …" and "Lead: …" lines in the order they were said, one line per turn. */
export function twoSides(you: Said[], lead: Said[]): string {
  const all = [...you.map((s) => ({ ...s, who: 'You' })), ...lead.map((s) => ({ ...s, who: 'Lead' }))]
    .filter((s) => s.text.trim())
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const lines: { who: string; text: string }[] = [];
  for (const s of all) {
    const last = lines.at(-1);
    if (last?.who === s.who) last.text += ` ${s.text.trim()}`;
    else lines.push({ who: s.who, text: s.text.trim() });
  }
  return lines.map((l) => `${l.who}: ${l.text}`).join('\n');
}

/** The code ARMOR read out, from a voicemail transcript: spoken digits may be words or split by spaces and commas. */
export function codeFrom(text: string): string | null {
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const t = text.toLowerCase().replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, (w) => String(w === 'oh' ? 0 : words.indexOf(w)));
  for (const run of t.match(/\d(?:[\s,.-]*\d)*/g) ?? []) {
    const d = run.replace(/\D/g, '');
    if (d.length >= 4 && d.length <= 8) return d;
    // Read out twice in one breath: "1 2 3 4 5, 1 2 3 4 5".
    if (d.length % 2 === 0 && d.slice(0, d.length / 2) === d.slice(d.length / 2) && d.length / 2 >= 4) return d.slice(0, d.length / 2);
  }
  return null;
}
