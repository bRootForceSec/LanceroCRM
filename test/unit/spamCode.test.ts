import { describe, it, expect } from 'vitest';
import { codeFrom } from '../../src/shared/phone.js';

describe('codeFrom: the code ARMOR reads out, from a voicemail transcript', () => {
  it('reads digits however Whisper wrote them', () => {
    expect(codeFrom('Your ARMOR verification code is 48213.')).toBe('48213');
    expect(codeFrom('Your code is 4, 8, 2, 1, 3. Goodbye.')).toBe('48213');
    expect(codeFrom('your code is four eight two one three')).toBe('48213');
    expect(codeFrom('Code: 4 8 2 1 3, again 4 8 2 1 3')).toBe('48213');
  });
  it('gives nothing when there is no code', () => {
    expect(codeFrom('Hi, this is Bob, call me back')).toBeNull();
    expect(codeFrom('I am 42')).toBeNull();
  });
});
