// The goal streak (Analytics → Streak): each day is graded by how many of the four daily goals you hit, and the streak
// is the run of days you hit all four, not broken by your days off.

export interface GoalDay {
  day: string;
  dials: number;
  pickups: number;
  appts: number;
  prezis: number;
}
export interface Goals {
  dials: number | null;
  contacts: number | null;
  appointments: number | null;
  presentations?: number | null;
}
export interface DaysOff {
  weekdays: number[];
  dates: string[];
}

/** All four goals are set: the tracker needs every one. */
export const goalsReady = (g: Goals): boolean => g.dials != null && g.contacts != null && g.appointments != null && g.presentations != null;

/** How many of the four goals the day hit (0-4). */
export function goalsHit(d: GoalDay, g: Goals): number {
  return [
    d.dials >= (g.dials ?? Infinity),
    d.pickups >= (g.contacts ?? Infinity),
    d.appts >= (g.appointments ?? Infinity),
    d.prezis >= (g.presentations ?? Infinity),
  ].filter(Boolean).length;
}

/** Weekday of a YYYY-MM-DD day, 0 Sunday to 6 Saturday. */
export const weekdayOf = (day: string): number => new Date(`${day}T12:00:00Z`).getUTCDay();

export const isOff = (day: string, off: DaysOff): boolean => off.dates.includes(day) || off.weekdays.includes(weekdayOf(day));

/** A day's square: hit all (4) to none (0), off, or not worked yet (today with nothing hit, and days to come). */
export type DayGrade = 0 | 1 | 2 | 3 | 4 | 'off' | 'later';

/** `since`: your first day with calls; days before it are blank, not misses. */
export function gradeDay(d: GoalDay, g: Goals, off: DaysOff, today: string, since: string | null = null): DayGrade {
  if (!since || d.day < since) return isOff(d.day, off) ? 'off' : 'later';
  if (d.day > today) return isOff(d.day, off) ? 'off' : 'later';
  const hit = goalsHit(d, g) as 0 | 1 | 2 | 3 | 4;
  // A day off you worked anyway shows what you did; one you didn't is grey.
  if (isOff(d.day, off) && hit < 4) return 'off';
  // Today isn't over: it shows what you've hit so far, but none hit yet isn't a miss.
  if (d.day === today && hit === 0) return 'later';
  return hit;
}

/** Days in a row you hit all four goals, back from today. Days off are skipped; today counts once it's done. */
export function streakOf(days: GoalDay[], g: Goals, off: DaysOff, today: string, since: string | null = null): number {
  let n = 0;
  for (const d of [...days].sort((a, b) => b.day.localeCompare(a.day))) {
    if (d.day > today) continue;
    const grade = gradeDay(d, g, off, today, since);
    if (grade === 4) n++;
    else if (grade === 'off' || d.day === today) continue;
    else break;
  }
  return n;
}
