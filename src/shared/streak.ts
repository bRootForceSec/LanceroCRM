// The streak (Analytics → Streak): a day counts when you hit your dial goal. A day that counts gets a tier from your
// other numbers: the lowest of the bronze/silver/gold/platinum levels that pickups, appts set and presentations all
// reach. The streak is the run of days that count, not broken by your days off.

export interface GoalDay {
  day: string;
  dials: number;
  pickups: number;
  appts: number;
  prezis: number;
}
export interface Goals {
  dials: number | null;
}
/** Bronze, silver, gold, platinum minimums for each number (null: not set). */
export interface Tiers {
  pickups: (number | null)[];
  appts: (number | null)[];
  prezis: (number | null)[];
}
export interface DaysOff {
  weekdays: number[];
  dates: string[];
}

export const TIER_NAMES = ['Bronze', 'Silver', 'Gold', 'Platinum'] as const;
export const TIER_METRICS = [
  { key: 'pickups', label: 'Pickups' },
  { key: 'appts', label: 'Appts set' },
  { key: 'prezis', label: 'Presentations' },
] as const;

/** The streak needs a dial goal. */
export const goalsReady = (g: Goals): boolean => g.dials != null && g.dials > 0;

/** The tier one number reaches: 0 none, 1 bronze to 4 platinum. A number with no minimums set reaches every tier. */
export function tierReached(n: number, mins: (number | null)[]): number {
  let t = 0;
  for (let i = 0; i < 4; i++) if (n >= (mins[i] ?? 0)) t = i + 1; else break;
  return t;
}

/** The day's tier: the lowest every number reaches (0 when no tier is set up at all). */
export function dayTier(d: GoalDay, tiers: Tiers): number {
  const set = TIER_METRICS.filter((m) => tiers[m.key].some((n) => n != null));
  if (!set.length) return 0;
  return Math.min(...set.map((m) => tierReached(d[m.key], tiers[m.key])));
}

/** The next tier a number is working toward today, or null at platinum (or with none set). */
export function nextTier(n: number, mins: (number | null)[]): { name: string; at: number } | null {
  for (let i = 0; i < 4; i++) {
    const at = mins[i];
    if (at != null && n < at) return { name: TIER_NAMES[i]!, at };
  }
  return null;
}

/**
 * Progress toward the next tier for the top bar: the tier reached (0-4), the next one's name (null at the top), and how
 * far from the last tier's minimum to the next one's you are (0-1).
 */
export function tierProgress(n: number, mins: (number | null)[]): { tier: number; next: string | null; at: number | null; pct: number } {
  const tier = tierReached(n, mins);
  const next = nextTier(n, mins);
  if (!next) return { tier, next: null, at: null, pct: 1 };
  const from = tier ? (mins[tier - 1] ?? 0) : 0;
  return { tier, next: next.name, at: next.at, pct: Math.max(0, Math.min(1, (n - from) / Math.max(1, next.at - from))) };
}

/** Weekday of a YYYY-MM-DD day, 0 Sunday to 6 Saturday. */
export const weekdayOf = (day: string): number => new Date(`${day}T12:00:00Z`).getUTCDay();

export const isOff = (day: string, off: DaysOff): boolean => off.dates.includes(day) || off.weekdays.includes(weekdayOf(day));

/** A day's square: missed the dial goal ('x'), hit it with tier 0 (plain) to 4 (platinum), off, or not yet. */
export type DayGrade = 'x' | 0 | 1 | 2 | 3 | 4 | 'off' | 'later';

/** `since`: your first day with calls; days before it are blank, not misses. */
export function gradeDay(d: GoalDay, g: Goals, tiers: Tiers, off: DaysOff, today: string, since: string | null = null): DayGrade {
  if (!since || d.day < since || d.day > today) return isOff(d.day, off) ? 'off' : 'later';
  const hit = d.dials >= (g.dials ?? Infinity);
  if (hit) return dayTier(d, tiers) as 0 | 1 | 2 | 3 | 4;
  // A day off you didn't make the dials on is grey; today isn't over, so it's not a miss yet.
  if (isOff(d.day, off) || d.day === today) return isOff(d.day, off) ? 'off' : 'later';
  return 'x';
}

/** Days in a row you hit the dial goal, back from today. Days off are skipped; today counts once you hit it. */
export function streakOf(days: GoalDay[], g: Goals, tiers: Tiers, off: DaysOff, today: string, since: string | null = null): number {
  let n = 0;
  for (const d of [...days].sort((a, b) => b.day.localeCompare(a.day))) {
    if (d.day > today) continue;
    const grade = gradeDay(d, g, tiers, off, today, since);
    if (typeof grade === 'number') n++;
    else if (grade === 'off' || d.day === today) continue;
    else break;
  }
  return n;
}
