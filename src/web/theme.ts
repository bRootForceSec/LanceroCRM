import { useState } from 'react';
import { getStored, setStored } from './storage';

// The look of the app, picked in Settings → App and kept on this computer. A theme is only colors and finish in
// styles.css (`:root[data-theme=…]`): the layout and sizes are the same in every theme.

export const THEMES = [
  { id: 'standard', label: 'Standard', help: 'Light, or dark when your computer is set to dark.' },
  { id: 'lancero', label: 'Lancero', help: 'Black and gold, from the Lancero Financial emblem.' },
] as const;
export type ThemeId = (typeof THEMES)[number]['id'];

const THEME_KEY = 'mpcrm.theme';

export function savedTheme(): ThemeId {
  const t = getStored(THEME_KEY);
  return THEMES.some((x) => x.id === t) ? (t as ThemeId) : 'standard';
}

/** Puts the theme on the page; called before the first render, so the page never flashes the other one. */
export function applyTheme(id: ThemeId) {
  document.documentElement.dataset.theme = id;
}

export function useTheme(): [ThemeId, (id: ThemeId) => void] {
  const [theme, set] = useState(savedTheme);
  return [theme, (id) => {
    setStored(THEME_KEY, id);
    applyTheme(id);
    set(id);
  }];
}
