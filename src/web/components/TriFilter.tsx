import { useEffect, useRef, useState } from 'react';

// A Leads filter where each choice cycles blank → ✓ → ✕ → blank: ✓ keeps leads in any of the ticked ones, ✕ leaves out
// leads in any of the crossed ones whatever else they match. Opens like a dropdown, with a search box for long lists.

export interface TriOption {
  id: string;
  name: string;
  /** Shown faintly after the name (a count, a state). */
  hint?: string;
  /** More words the search box matches (a state's full name). */
  also?: string;
  color?: string;
}
export interface TriValue { inc: string[]; exc: string[] }
export const NO_TRI: TriValue = { inc: [], exc: [] };

/** The query parameters for a ✓ / ✕ pair. */
export function triParams(v: TriValue, inName: string, outName: string): Record<string, string | undefined> {
  return { [inName]: v.inc.join(',') || undefined, [outName]: v.exc.join(',') || undefined };
}

export function TriFilter({ label, all, options, value, onChange, search = false }: {
  label: string;
  /** What the closed filter says with nothing picked, like "All statuses". */
  all: string;
  options: TriOption[];
  value: TriValue;
  onChange: (v: TriValue) => void;
  search?: boolean;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [find, setFind] = useState('');
  useEffect(() => {
    const close = (e: MouseEvent) => { if (ref.current?.open && !ref.current.contains(e.target as Node)) ref.current.open = false; };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);
  const stateOf = (id: string) => (value.inc.includes(id) ? 'inc' : value.exc.includes(id) ? 'exc' : 'none');
  const cycle = (id: string) => {
    const s = stateOf(id);
    const inc = value.inc.filter((x) => x !== id);
    const exc = value.exc.filter((x) => x !== id);
    onChange(s === 'none' ? { inc: [...inc, id], exc } : s === 'inc' ? { inc, exc: [...exc, id] } : { inc, exc });
  };
  const nameOf = (id: string) => options.find((o) => o.id === id)?.name ?? id;
  const words = [...value.inc.map((id) => nameOf(id)), ...value.exc.map((id) => `not ${nameOf(id)}`)];
  const summary = !words.length ? all : words.length <= 2 ? words.join(', ') : `✓ ${value.inc.length} · ✕ ${value.exc.length}`;
  const q = find.trim().toLowerCase();
  const shown = q ? options.filter((o) => `${o.name} ${o.hint ?? ''} ${o.also ?? ''}`.toLowerCase().includes(q)) : options;
  return (
    <details className={`status-filter tri-filter${words.length ? ' active' : ''}`} ref={ref} data-filter={label}>
      <summary title={`${label}: click a choice once for ✓ (only these), twice for ✕ (never these), a third time to clear`}>{summary}</summary>
      <div className="status-filter-menu" role="group" aria-label={label}>
        {search && <input type="search" placeholder="Search" aria-label={`Search ${label.toLowerCase()}`} value={find} onChange={(e) => setFind(e.target.value)} autoFocus />}
        {shown.map((o) => {
          const s = stateOf(o.id);
          return (
            <button key={o.id} type="button" className={`tri-row ${s}`} aria-label={`${o.name}: ${s === 'inc' ? 'only these' : s === 'exc' ? 'never these' : 'any'}`} onClick={() => cycle(o.id)}>
              <span className={`tri-box ${s}`} aria-hidden="true">{s === 'inc' ? '✓' : s === 'exc' ? '✕' : ''}</span>
              {o.color && <span className={`status-dot c-${o.color}`} />}
              {o.name}
              {o.hint && <span className="status-count">{o.hint}</span>}
            </button>
          );
        })}
        {!shown.length && <span className="muted">Nothing matches.</span>}
        {words.length > 0 && <button className="btn small" type="button" onClick={() => onChange(NO_TRI)}>{all}</button>}
      </div>
    </details>
  );
}
