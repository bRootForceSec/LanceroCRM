import { useEffect, useState } from 'react';
import { api } from '../api';
import { setStored } from '../storage';
import { useApp } from '../App';
import { addDays, startOfDay, ymd } from '../when';
import { useSave } from '../pages/CallingSettingsCards';
import { goalsReady, gradeDay, streakOf, type DayGrade, type DaysOff, type GoalDay, type Goals } from '../../shared/streak';

// The goal streak (Analytics → Streak): a square for each day, colored by how many of your four daily goals you hit,
// and the run of days you hit all four. Days off (weekly, or picked dates, upcoming ones too) don't break it.

interface StreakData { goals: Goals; days_off: DaysOff; since: string | null; days: GoalDay[] }

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const GRADE_WORDS: Record<string, string> = { 4: 'every goal', 3: 'all but one goal', 2: 'two goals', 1: 'one goal', 0: 'no goals', off: 'day off', later: '' };
const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Your days from `weeks` weeks back (from a Sunday) to `ahead` weeks on, refreshed when your calls or settings change. */
export function useStreak(weeks: number, ahead: number) {
  const { statsVersion, calling, toast } = useApp();
  const [data, setData] = useState<StreakData | null>(null);
  useEffect(() => {
    const today = startOfDay(new Date());
    const from = addDays(today, -today.getDay() - 7 * weeks);
    const to = addDays(today, 6 - today.getDay() + 7 * ahead);
    api.get<StreakData>('/stats/streak', { from_day: ymd(from), to_day: ymd(to), tz: tz() }).then(setData, (e: Error) => toast(`Couldn't load your streak: ${e.message}`, 'error'));
  }, [weeks, ahead, statsVersion, calling, toast]);
  return data;
}

/** The streak in the top bar: shows once all four goals are set; click it for the grid. */
export function StreakBadge() {
  const { go } = useApp();
  const data = useStreak(52, 0);
  if (!data || !goalsReady(data.goals)) return null;
  const n = streakOf(data.days, data.goals, data.days_off, ymd(new Date()), data.since);
  return (
    <button type="button" className="stat streak-badge" title="Days in a row you hit every daily goal (days off don't break it): click to see your days"
      onClick={() => { setStored('mpcrm.analytics.tab', 'streak'); window.dispatchEvent(new CustomEvent('mpcrm:analytics-tab', { detail: 'streak' })); go('analytics'); }}>
      🔥 <b>{n}</b>
    </button>
  );
}

export function StreakView() {
  const { calling, go } = useApp();
  const save = useSave();
  const data = useStreak(25, 4);
  if (!data || !calling) return <div className="empty">Loading…</div>;
  if (!goalsReady(data.goals)) {
    return (
      <div className="card">
        <h2>Goal streak</h2>
        <p>Set all four daily goals (dials, pickups, appts set and presentations) to start your streak.</p>
        <button className="btn primary" onClick={() => go('settings')}>Set your goals</button>
      </div>
    );
  }
  const today = ymd(new Date());
  const off = calling.settings.days_off;
  const setOff = (days_off: DaysOff) => void save({ ...calling.settings, days_off });
  const toggleDate = (day: string) =>
    setOff({ ...off, dates: off.dates.includes(day) ? off.dates.filter((d) => d !== day) : [...off.dates, day].sort() });
  const grades = data.days.map((d) => ({ d, g: gradeDay(d, data.goals, off, today, data.since) }));
  const n = streakOf(data.days, data.goals, off, today, data.since);
  const green = grades.filter((x) => x.g === 4).length;
  const g = data.goals;
  const words = (d: GoalDay, grade: DayGrade) =>
    `${d.day}${grade === 'later' ? '' : `: ${GRADE_WORDS[grade]}`}\nDials ${d.dials}/${g.dials} · Pickups ${d.pickups}/${g.contacts} · Appts set ${d.appts}/${g.appointments} · Presentations ${d.prezis}/${g.presentations}\nClick to mark it ${off.dates.includes(d.day) ? 'a working day' : 'a day off'}`;
  return (
    <div className="card streak-card">
      <div className="row streak-head">
        <div className="streak-count"><span aria-hidden="true">🔥</span> <b>{n}</b> day{n === 1 ? '' : 's'} in a row</div>
        <span className="muted">{green} day{green === 1 ? '' : 's'} with every goal in the last 6 months</span>
      </div>
      <div className="streak-grid" role="grid" aria-label="Your days">
        {WEEKDAYS.map((w, i) => <span key={w} className="streak-wd" style={{ gridRow: i + 1 }}>{i % 2 ? w : ''}</span>)}
        {grades.map(({ d, g: grade }) => (
          <button key={d.day} type="button" className={`streak-day g-${grade}${d.day === today ? ' today' : ''}`} title={words(d, grade)}
            aria-label={words(d, grade)} onClick={() => toggleDate(d.day)}>
            {grade === 0 ? '✕' : ''}
          </button>
        ))}
      </div>
      <div className="row streak-legend">
        {([4, 3, 2, 1, 0, 'off'] as const).map((k) => <span key={k}><span className={`streak-day g-${k}`}>{k === 0 ? '✕' : ''}</span> {GRADE_WORDS[k]}</span>)}
      </div>
      <div className="row" style={{ marginTop: 12, gap: 10 }}>
        <span>Days I don't work:</span>
        {WEEKDAYS.map((w, i) => (
          <label key={w} className="choice-inline">
            <input type="checkbox" checked={off.weekdays.includes(i)}
              onChange={(e) => setOff({ ...off, weekdays: e.target.checked ? [...off.weekdays, i].sort() : off.weekdays.filter((x) => x !== i) })} /> {w}
          </label>
        ))}
      </div>
      <p className="help">Click any day, past or coming up, to mark it a day off (or a working day again). Days off don't break your streak.</p>
    </div>
  );
}
