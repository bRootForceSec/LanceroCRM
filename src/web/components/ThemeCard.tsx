import { THEMES, useTheme } from '../theme';

/** Settings → App: the app's look. Only colors and finish change, never the layout. */
export function ThemeCard() {
  const [theme, setTheme] = useTheme();
  return (
    <div className="card">
      <h2>Theme</h2>
      <div className="theme-choices" role="radiogroup" aria-label="Theme">
        {THEMES.map((t) => (
          <label key={t.id} className={`theme-choice${theme === t.id ? ' active' : ''}`}>
            <input type="radio" name="theme" checked={theme === t.id} onChange={() => setTheme(t.id)} />
            <span className={`theme-swatch ${t.id}`} aria-hidden="true" />
            <span>
              <b>{t.label}</b>
              <span className="help">{t.help}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
