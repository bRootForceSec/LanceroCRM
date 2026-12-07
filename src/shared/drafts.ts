// Import draft shapes the server stores and the UI shows.

/** Where a draft row stands in your review. */
export type Review = 'auto' | 'needs_review' | 'ok' | 'discarded';

/** How far reading a draft has got. */
export interface DraftProgress {
  phase: 'text' | 'ai' | 'done';
  total: number;
  text_done: number;
  ai_total: number;
  ai_done: number;
  ai_failed: number;
  cost_usd: number;
  reader: string | null;
  error?: string | null;
}

/**
 * Reads the lead numbers you type to leave out of an import, like "3, 17 and 26" or "40-45".
 * Gives the numbers in order without repeats, or what it couldn't read.
 */
export function readLeadNumbers(text: string): { numbers: number[] } | { error: string } {
  const parts = text
    .replace(/\s*(?:-|–|\bto\b)\s*/gi, '-')
    .split(/(?:[\s,;&]|\band\b)+/i)
    .filter(Boolean);
  const out = new Set<number>();
  for (const p of parts) {
    const m = /^#?(\d+)(?:-#?(\d+))?$/.exec(p);
    if (!m) return { error: `"${p}" isn't a number` };
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b < 1) return { error: 'Numbers start at 1' };
    if (b < a) return { error: `"${p}" goes backwards` };
    if (b - a > 10_000) return { error: `"${p}" is too many at once` };
    for (let n = a; n <= b; n++) out.add(n);
  }
  return { numbers: [...out].sort((x, y) => x - y) };
}
