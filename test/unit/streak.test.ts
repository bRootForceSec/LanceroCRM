import { describe, expect, it } from 'vitest';
import { goalsHit, goalsReady, gradeDay, streakOf, type GoalDay } from '../../src/shared/streak.js';

const g = { dials: 100, contacts: 10, appointments: 2, presentations: 1 };
const off = { weekdays: [0, 6], dates: ['2026-12-09'] };
const day = (d: string, hit: number): GoalDay => ({ day: d, dials: hit >= 1 ? 100 : 0, pickups: hit >= 2 ? 10 : 0, appts: hit >= 3 ? 2 : 0, prezis: hit >= 4 ? 1 : 0 });

describe('goal streak', () => {
  it('needs all four goals, and counts the ones hit', () => {
    expect(goalsReady({ ...g, presentations: null })).toBe(false);
    expect(goalsReady(g)).toBe(true);
    expect(goalsHit(day('2026-12-14', 3), g)).toBe(3);
  });

  it('grades days: off is grey unless every goal was hit, today with nothing yet is not a miss, days to come are blank', () => {
    const today = '2026-12-15'; // a Tuesday
    expect(gradeDay(day('2026-12-14', 2), g, off, today, '2026-12-01')).toBe(2);
    expect(gradeDay(day('2026-12-13', 0), g, off, today, '2026-12-01')).toBe('off'); // Sunday
    expect(gradeDay(day('2026-12-13', 4), g, off, today, '2026-12-01')).toBe(4);
    expect(gradeDay(day('2026-12-15', 0), g, off, today, '2026-12-01')).toBe('later');
    expect(gradeDay(day('2026-12-16', 0), g, off, today, '2026-12-01')).toBe('later');
    expect(gradeDay(day('2026-12-19', 0), g, off, today, '2026-12-01')).toBe('off');
    // Before your first call: blank, not a miss.
    expect(gradeDay(day('2026-11-30', 0), g, off, today, '2026-12-01')).toBe('later');
  });

  it('runs back from today through all-four days, skipping days off and an unfinished today', () => {
    const today = '2026-12-15';
    const days = [
      day('2026-12-08', 4), day('2026-12-09', 0), day('2026-12-10', 4), day('2026-12-11', 4),
      day('2026-12-12', 0), day('2026-12-13', 0), day('2026-12-14', 4), day('2026-12-15', 1),
    ];
    // 14, (weekend off), 11, 10, (9 off), 8
    expect(streakOf(days, g, off, today, '2026-12-01')).toBe(4);
    expect(streakOf([...days.slice(0, 2), day('2026-12-10', 3), ...days.slice(3)], g, off, today, '2026-12-01')).toBe(2);
  });
});
