import { describe, expect, it } from 'vitest';
import { tempDb } from '../helpers.js';
import { milesBetween, searchTowns, townKey } from '../../src/server/domain/towns.js';

const names = (q: string) => searchTowns(tempDb().db, q).map((t) => `${t.name}, ${t.state}`);

describe('town search for New number', () => {
  it('ignores spaces, punctuation, capitals and Saint/Fort spellings', () => {
    expect(townKey('La Porte')).toBe(townKey('laporte'));
    expect(townKey('St. Joseph')).toBe(townKey('Saint Joseph'));
    expect(names('laporte')).toContain('La Porte, IN');
    expect(names('LA-PORTE')).toContain('La Porte, IN');
    expect(names('fortwayne')[0]).toBe('Fort Wayne, IN');
    expect(names('ft wayne')[0]).toBe('Fort Wayne, IN');
  });

  it('finds a town a letter or two off, narrows by state, and takes a ZIP', () => {
    expect(names('Indianapolos')).toContain('Indianapolis, IN');
    expect(names('springfield il')).toEqual(['Springfield, IL']);
    expect(names('46802')).toEqual(['Fort Wayne, IN']);
    expect(names('x')).toEqual([]);
  });

  it('measures miles', () => {
    expect(Math.round(milesBetween({ lat: 41.08, lng: -85.14 }, { lat: 39.77, lng: -86.16 }))).toBeGreaterThan(95);
  });
});
