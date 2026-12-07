import { describe, it, expect } from 'vitest';
import { readLeadNumbers } from '../../src/shared/drafts.js';

describe('reading the lead numbers to leave out', () => {
  it('takes them the way an upline writes them', () => {
    expect(readLeadNumbers('3, 17, and 26')).toEqual({ numbers: [3, 17, 26] });
    expect(readLeadNumbers('26 3 17 3')).toEqual({ numbers: [3, 17, 26] });
    expect(readLeadNumbers('#4; #9 & 12')).toEqual({ numbers: [4, 9, 12] });
    expect(readLeadNumbers('40-43, 45 to 46, 50 – 50')).toEqual({ numbers: [40, 41, 42, 43, 45, 46, 50] });
    expect(readLeadNumbers('  ')).toEqual({ numbers: [] });
  });

  it('says what it could not read', () => {
    expect(readLeadNumbers('3, seventeen')).toEqual({ error: '"seventeen" isn\'t a number' });
    expect(readLeadNumbers('0')).toEqual({ error: 'Numbers start at 1' });
    expect(readLeadNumbers('9-4')).toEqual({ error: '"9-4" goes backwards' });
  });
});
