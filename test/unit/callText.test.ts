import { describe, it, expect } from 'vitest';
import { loudEnough, twoSides } from '../../src/web/callText.js';

describe('a recorded call written out', () => {
  it('puts both sides in the order they were said, one line per turn', () => {
    const you = [{ from: 0, to: 2, text: ' Hi, is this Jane?' }, { from: 6, to: 8, text: ' Great.' }, { from: 8.5, to: 10, text: ' I was calling about your mortgage.' }];
    const lead = [{ from: 2.5, to: 4, text: ' Yes, who is this?' }, { from: 11, to: 12, text: ' ' }];
    expect(twoSides(you, lead)).toBe('You: Hi, is this Jane?\nLead: Yes, who is this?\nYou: Great. I was calling about your mortgage.');
    expect(twoSides([], [])).toBe('');
  });

  it("leaves out a side's quiet stretches, where the AI would make words up", () => {
    const rate = 100;
    const a = new Float32Array(300);
    for (let i = 100; i < 200; i++) a[i] = i % 2 ? 0.2 : -0.2;
    expect(loudEnough(a, rate, 0, 1)).toBe(false);
    expect(loudEnough(a, rate, 1, 2)).toBe(true);
    expect(loudEnough(a, rate, 5, 6)).toBe(false);
  });
});
