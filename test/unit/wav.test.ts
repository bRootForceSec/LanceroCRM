import { describe, expect, it } from 'vitest';
import { encodeWav } from '../../src/web/wav';

describe('encodeWav', () => {
  it('writes a mono 16-bit 16 kHz WAV, clipping samples past full scale', () => {
    const w = encodeWav(new Float32Array([0, 1, -1, 2]));
    const v = new DataView(w.buffer);
    expect(new TextDecoder().decode(w.slice(0, 4))).toBe('RIFF');
    expect(new TextDecoder().decode(w.slice(8, 12))).toBe('WAVE');
    expect(w.length).toBe(44 + 8);
    expect(v.getUint32(24, true)).toBe(16000);
    expect([v.getInt16(44, true), v.getInt16(46, true), v.getInt16(48, true), v.getInt16(50, true)]).toEqual([0, 32767, -32767, 32767]);
  });
});
