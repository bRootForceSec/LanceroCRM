import { describe, expect, it } from 'vitest';
import { townFromRateCenter } from '../../src/shared/phone.js';

describe('townFromRateCenter', () => {
  it('reads a rate center as a town name', () => {
    expect(townFromRateCenter('MISHAWAKA')).toBe('Mishawaka');
    expect(townFromRateCenter('SOUTH BEND')).toBe('South Bend');
    expect(townFromRateCenter('FT WAYNE')).toBe('Fort Wayne');
    expect(townFromRateCenter('COLORADO SPGS')).toBe('Colorado Springs');
    expect(townFromRateCenter('MT VERNON')).toBe('Mount Vernon');
    expect(townFromRateCenter('N VERNON')).toBe('North Vernon');
    expect(townFromRateCenter('MCALLEN')).toBe('McAllen');
    expect(townFromRateCenter('  ELKHART ')).toBe('Elkhart');
  });

  it('gives nothing for an empty rate center', () => {
    expect(townFromRateCenter(null)).toBeNull();
    expect(townFromRateCenter(undefined)).toBeNull();
    expect(townFromRateCenter('  ')).toBeNull();
  });
});
