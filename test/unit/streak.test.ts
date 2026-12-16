import { describe, expect, it } from 'vitest';
import { dayTier, tierProgress, goalsReady, gradeDay, nextTier, streakOf, tierReached, type GoalDay } from '../../src/shared/streak.js';

const g = { dials: 200 };
const tiers = { pickups: [10, 20, 30, 40], appts: [1, 2, 3, 4], prezis: [null, 1, 2, 3] };
const off = { weekdays: [0, 6], dates: ['2026-12-09'] };
const since = '2026-12-01';
const day = (d: string, dials: number, pickups = 0, appts = 0, prezis = 0): GoalDay => ({ day: d, dials, pickups, appts, prezis });

describe('streak', () => {
  it('needs a dial goal', () => {
    expect(goalsReady({ dials: null })).toBe(false);
    expect(goalsReady(g)).toBe(true);
  });

  it('a day takes the lowest tier all three numbers reach; a minimum not set is always reached', () => {
    expect(tierReached(25, tiers.pickups)).toBe(2);
    expect(tierReached(5, tiers.pickups)).toBe(0);
    expect(tierReached(0, tiers.prezis)).toBe(1);
    expect(dayTier(day('x', 200, 35, 3, 1), tiers)).toBe(2); // gold, gold, silver
    expect(dayTier(day('x', 200, 45, 4, 3), tiers)).toBe(4);
    expect(dayTier(day('x', 200, 5, 4, 3), tiers)).toBe(0);
    expect(dayTier(day('x', 200), { pickups: [null, null, null, null], appts: [null, null, null, null], prezis: [null, null, null, null] })).toBe(0);
    expect(nextTier(12, tiers.pickups)).toEqual({ name: 'Silver', at: 20 });
    expect(nextTier(45, tiers.pickups)).toBeNull();
    expect(tierProgress(15, tiers.pickups)).toEqual({ tier: 1, next: 'Silver', at: 20, pct: 0.5 });
    expect(tierProgress(5, tiers.pickups)).toEqual({ tier: 0, next: 'Bronze', at: 10, pct: 0.5 });
    expect(tierProgress(50, tiers.pickups)).toEqual({ tier: 4, next: null, at: null, pct: 1 });
  });

  it('grades days: dial goal missed is an X, a day off or today is never a miss, days before your first call are blank', () => {
    const today = '2026-12-15'; // a Tuesday
    expect(gradeDay(day('2026-12-14', 150, 50, 5, 5), g, tiers, off, today, since)).toBe('x');
    expect(gradeDay(day('2026-12-14', 200, 35, 3, 1), g, tiers, off, today, since)).toBe(2);
    expect(gradeDay(day('2026-12-13', 0), g, tiers, off, today, since)).toBe('off');
    expect(gradeDay(day('2026-12-13', 210), g, tiers, off, today, since)).toBe(0);
    expect(gradeDay(day('2026-12-15', 50), g, tiers, off, today, since)).toBe('later');
    expect(gradeDay(day('2026-12-16', 0), g, tiers, off, today, since)).toBe('later');
    expect(gradeDay(day('2026-11-30', 0), g, tiers, off, today, since)).toBe('later');
  });

  it('runs back from today through days that hit the dial goal, skipping days off and an unfinished today', () => {
    const today = '2026-12-15';
    const days = [
      day('2026-12-08', 200), day('2026-12-09', 0), day('2026-12-10', 250), day('2026-12-11', 200),
      day('2026-12-12', 0), day('2026-12-13', 0), day('2026-12-14', 201), day('2026-12-15', 10),
    ];
    expect(streakOf(days, g, tiers, off, today, since)).toBe(4);
    expect(streakOf([...days.slice(0, 2), day('2026-12-10', 199), ...days.slice(3)], g, tiers, off, today, since)).toBe(2);
  });
});
