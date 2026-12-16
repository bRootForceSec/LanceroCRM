import { Fragment, useEffect, useState } from 'react';
import { api } from '../api';
import { setStored } from '../storage';
import { useApp } from '../App';
import { addDays, startOfDay, ymd } from '../when';
import { useSave } from '../pages/CallingSettingsCards';
import { goalsReady, gradeDay, streakOf, TIER_METRICS, TIER_NAMES, tierReached, type DayGrade, type DaysOff, type GoalDay, type Goals, type Tiers } from '../../shared/streak';

// The goal streak (Analytics → Streak): a square for each day, colored by how many of your four daily goals you hit,
// and the run of days you hit all four. Days off (weekly, or picked dates, upcoming ones too) don't break it.

interface StreakData { goals: Goals; tiers: Tiers; days_off: DaysOff; since: string | null; days: GoalDay[] }

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const GRADE_WORDS: Record<string, string> = { x: 'missed dials', 0: 'hit dials', 1: 'Bronze', 2: 'Silver', 3: 'Gold', 4: 'Platinum', off: 'day off', later: '' };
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
  const n = streakOf(data.days, data.goals, data.tiers, data.days_off, ymd(new Date()), data.since);
  return (
    <button type="button" className="stat streak-badge" title="Days in a row you hit your dial goal (days off don't break it): click to see your days"
      onClick={() => { setStored('mpcrm.analytics.tab', 'streak'); window.dispatchEvent(new CustomEvent('mpcrm:analytics-tab', { detail: 'streak' })); go('analytics'); }}>
      🔥 <b>{n}</b>
    </button>
  );
}

export function StreakView() {
  const { calling, go } = useApp();
  const save = useSave();
  const data = useStreak(25, 4);
  // The square under the mouse (or keyboard focus), and where to show its numbers.
  const [tip, setTip] = useState<{ d: GoalDay; grade: DayGrade; x: number; y: number } | null>(null);
  if (!data || !calling) return <div className="empty">Loading…</div>;
  if (!goalsReady(data.goals)) {
    return (
      <div className="card">
        <h2>Streak</h2>
        <p>Set your daily dial goal to start your streak.</p>
        <button className="btn primary" onClick={() => go('settings')}>Set your goals</button>
      </div>
    );
  }
  const today = ymd(new Date());
  const off = calling.settings.days_off;
  const setOff = (days_off: DaysOff) => void save({ ...calling.settings, days_off });
  const toggleDate = (day: string) =>
    setOff({ ...off, dates: off.dates.includes(day) ? off.dates.filter((d) => d !== day) : [...off.dates, day].sort() });
  const grades = data.days.map((d) => ({ d, g: gradeDay(d, data.goals, data.tiers, off, today, data.since) }));
  const n = streakOf(data.days, data.goals, data.tiers, off, today, data.since);
  const hits = grades.filter((x) => typeof x.g === 'number').length;
  const goal = data.goals.dials ?? 0;
  /** The tier one number reached that day, by name ('' for none). */
  const tierOf = (d: GoalDay, key: (typeof TIER_METRICS)[number]['key']) => {
    const set = data.tiers[key].some((x) => x != null);
    const t = tierReached(d[key], data.tiers[key]);
    return set && t ? TIER_NAMES[t - 1]! : '';
  };
  const words = (d: GoalDay) =>
    `${d.day.slice(5)}: ${d.dials}/${goal} dials ${d.dials >= goal ? 'hit' : 'missed'}, ${TIER_METRICS.map((m) => `${d[m.key]} ${m.label}${tierOf(d, m.key) ? ` ${tierOf(d, m.key)}` : ''}`).join(', ')}`;
  const show = (d: GoalDay, grade: DayGrade) => (e: React.SyntheticEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ d, grade, x: r.left + r.width / 2, y: r.top });
  };
  return (
    <div className="card streak-card">
      <div className="row streak-head">
        <div className="streak-count"><span aria-hidden="true">🔥</span> <b>{n}</b> day{n === 1 ? '' : 's'} in a row</div>
        <span className="muted">{hits} day{hits === 1 ? '' : 's'} at {goal}+ dials in the last 6 months</span>
      </div>
      <div className="streak-grid" role="grid" aria-label="Your days">
        {WEEKDAYS.map((w, i) => <span key={w} className="streak-wd" style={{ gridRow: i + 1 }}>{i % 2 ? w : ''}</span>)}
        {grades.map(({ d, g: grade }) => (
          <button key={d.day} type="button" className={`streak-day g-${grade}${d.day === today ? ' today' : ''}`}
            aria-label={words(d)} onClick={() => toggleDate(d.day)}
            onMouseEnter={show(d, grade)} onFocus={show(d, grade)} onMouseLeave={() => setTip(null)} onBlur={() => setTip(null)}>
            {grade === 'x' ? '✕' : typeof grade === 'number' ? '✓' : ''}
          </button>
        ))}
      </div>
      {tip && (
        <div className="streak-tip" role="tooltip" style={{ left: tip.x, top: tip.y }}>
          <div className="streak-tip-day">{tip.d.day.slice(5)}</div>
          {tip.d.day > today ? (
            <div className="muted">{tip.grade === 'off' ? 'Day off' : 'Coming up'}</div>
          ) : (
            <div className="streak-tip-rows">
              <span className="n">{tip.d.dials}/{goal}</span>
              <span>Dials</span>
              <span className={tip.d.dials >= goal ? 'hit' : 'miss'}>{tip.d.dials >= goal ? '✓' : '✕'}</span>
              {TIER_METRICS.map((m) => (
                <Fragment key={m.key}>
                  <span className="n">{tip.d[m.key]}</span>
                  <span>{m.label}</span>
                  <span className={`tier-word t-${tierOf(tip.d, m.key).toLowerCase() || 'none'}`}>{tierOf(tip.d, m.key) || '–'}</span>
                </Fragment>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="row streak-legend">
        {(['x', 0, 1, 2, 3, 4, 'off'] as const).map((k) => <span key={k}><span className={`streak-day g-${k}`}>{k === 'x' ? '✕' : typeof k === 'number' ? '✓' : ''}</span> {GRADE_WORDS[k]}</span>)}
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
