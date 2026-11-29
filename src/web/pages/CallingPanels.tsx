import { useEffect, useRef, useState, type RefObject } from 'react';
import { api, fmtPhone, fmtRelative, type LeadDetail, type RecentOutcome } from '../api';
import { useApp } from '../App';
import { StatusBadge } from '../components/LeadDetails';
import type { Saved } from './LogCall';
import { leadIdInText } from '../../shared/leadLink';

// The smaller parts of the Calling screen: the incoming-call lookup, the Every button switch, the undo
// bar, the script and the recent outcomes.

/** How long a saved call can be undone. */
export const UNDO_MS = 10_000;

interface LookupRow {
  id: string;
  first_name: string | null;
  last_name: string | null;
  phone_e164: string | null;
  city: string | null;
  state: string | null;
  county: string | null;
  status: string;
  attempts_total: number;
  last_call_at: string | null;
}

/**
 * Incoming call: type part of their number (or a name) and open the lead, any status, without touching the list.
 * Enter opens the top match; the arrow keys pick another. When no lead has the number, Enter starts a blank lead with
 * just that number, to call and fill in.
 */
export function CallerLookup({ inputRef, hotkey, onOpen }: { inputRef: RefObject<HTMLInputElement | null>; hotkey: string; onOpen: (id: string) => void }) {
  const { toast } = useApp();
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<LookupRow[] | null>(null);
  const [hi, setHi] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    const s = q.trim();
    // A lead link pasted from an appointment opens that lead.
    const linked = leadIdInText(s);
    if (linked) {
      onOpen(linked);
      setQ('');
      setRows(null);
      return;
    }
    const digits = s.replace(/\D/g, '');
    // Four digits are enough for a number; two letters for a name.
    if (digits.length < 4 && s.replace(/[^a-z]/gi, '').length < 2) {
      setRows(null);
      return;
    }
    const n = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const r = (await api.get<{ rows: LookupRow[] }>('/leads', { search: digits.length >= 4 ? digits : s })).rows;
        if (n === seq.current) {
          setRows(r.slice(0, 8));
          setHi(0);
        }
      } catch (e: any) {
        toast(e.message, 'error');
      }
    }, 150);
    return () => clearTimeout(t);
  }, [q, toast, onOpen]);

  const done = (id: string) => {
    onOpen(id);
    setQ('');
    setRows(null);
    inputRef.current?.blur();
  };
  const open = (r: LookupRow | undefined) => {
    if (r) done(r.id);
  };
  // A whole number (10 digits, or 11 starting with 1) that no lead has can start a blank lead.
  const digits = q.replace(/\D/g, '');
  const whole = digits.length === 10 || (digits.length === 11 && digits.startsWith('1'));
  const startBlank = async () => {
    try {
      const r = await api.post<{ id: string; created: boolean }>('/leads/typed-in', { phone: q.trim() });
      if (r.created) toast(`Started a blank lead for ${fmtPhone(`+1${digits.slice(-10)}`)}. Fill it in as you talk.`);
      done(r.id);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <div className="lookup">
      <input
        ref={inputRef}
        type="search"
        placeholder={`Incoming call? Type their number, or paste a lead link  ( ${hotkey} )`}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { setQ(''); setRows(null); (e.target as HTMLInputElement).blur(); }
          else if (e.key === 'Enter') {
            e.preventDefault();
            if (rows?.length) open(rows[hi]);
            else if (whole) void startBlank();
          }
          else if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min((rows?.length ?? 1) - 1, h + 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
        }}
        onBlur={() => setTimeout(() => setRows(null), 150)}
        aria-label="Look up a caller by phone number"
        autoComplete="off"
      />
      {rows && (
        <ul className="lookup-results" role="listbox">
          {rows.length === 0 && (
            whole ? (
              <li role="option" aria-selected className="hi" onMouseDown={(e) => { e.preventDefault(); void startBlank(); }}>
                No lead has that number. <b>Enter</b> starts a blank lead for {fmtPhone(`+1${digits.slice(-10)}`)} to call.
              </li>
            ) : <li className="muted">No lead has that number.</li>
          )}
          {rows.map((r, i) => (
            <li key={r.id} role="option" aria-selected={i === hi} className={i === hi ? 'hi' : ''}
              onMouseDown={(e) => { e.preventDefault(); open(r); }} onMouseEnter={() => setHi(i)}>
              <b>{[r.first_name, r.last_name].filter(Boolean).join(' ') || 'No name'}</b> <StatusBadge status={r.status} />
              <span className="sub">
                {fmtPhone(r.phone_e164)} · {r.county ? `${r.county} Co.` : r.city ?? r.state ?? '?'} · {r.attempts_total ? `${r.attempts_total} attempt${r.attempts_total > 1 ? 's' : ''}, last ${fmtRelative(r.last_call_at)}` : 'never called'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Every button: shows the buttons whose condition is false for this lead too (Automation → Calling screen). */
export function EveryButton({ on, onChange, hotkey }: { on: boolean; onChange: () => void; hotkey: string }) {
  return (
    <label className="mode-switch" title={`The buttons whose show-when condition is false for this lead show too${hotkey ? `. Press ${hotkey}` : ''}`}>
      <input type="checkbox" checked={on} onChange={onChange} /> Every button {hotkey && <kbd>{hotkey}</kbd>}
    </label>
  );
}

/** Switch the lead sheet to one you saved (Automation → Calling screen). Shown only once you've saved one. */
export function SheetSwitch() {
  const { calling, setCalling, toast } = useApp();
  const s = calling?.settings;
  if (!calling || !s?.sheet_layouts.length) return null;
  const current = s.sheet_layouts.find((l) => JSON.stringify(l.sheet) === JSON.stringify(s.sheet))?.name ?? '';
  const use = async (name: string) => {
    const l = s.sheet_layouts.find((x) => x.name === name);
    if (!l) return;
    try {
      setCalling(await api.put<NonNullable<typeof calling>>('/settings/calling', { ...s, sheet: l.sheet }));
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  return (
    <select aria-label="Lead sheet" value={current} onChange={(e) => void use(e.target.value)} title="Switch to a lead sheet you saved (Automation → Calling screen)">
      {!current && <option value="">Lead sheet: as set</option>}
      {s.sheet_layouts.map((l) => <option key={l.name} value={l.name}>Lead sheet: {l.name}</option>)}
    </select>
  );
}

export function UndoBar({ saved, undoKey, onUndo, onExpire }: { saved: Saved; undoKey: string; onUndo: () => void; onExpire: () => void }) {
  const [left, setLeft] = useState(Math.ceil((UNDO_MS - (Date.now() - saved.at)) / 1000));
  useEffect(() => {
    const t = setInterval(() => {
      const l = Math.ceil((UNDO_MS - (Date.now() - saved.at)) / 1000);
      if (l <= 0) onExpire();
      else setLeft(l);
    }, 250);
    return () => clearInterval(t);
  }, [saved, onExpire]);
  return (
    <div className="undo-bar" role="status">
      Saved for {saved.name}: <b>{saved.label}</b>{saved.dials > 1 ? ` · ${saved.dials} dials` : ''}
      <button className="btn small" onClick={onUndo}>Undo <kbd>{undoKey}</kbd></button>
      <span className="muted">{left}s</span>
    </div>
  );
}

/** The lead's next working number after the one being called, if it has one. */
export function otherNumber(d: LeadDetail): string | null {
  const blocked: string[] = d.state?.blocked_phones_json ? JSON.parse(d.state.blocked_phones_json) : [];
  const now = d.state?.active_phone_e164 ?? d.lead.phone_e164;
  return [d.lead.phone_e164, ...d.lead.other_phones.map((p) => p.e164)].find((p) => p && p !== now && !blocked.includes(p)) ?? null;
}

/** The last outcomes you set, newest first: click one to open that lead and fix it, even after clearing the list. */
export function Recent({ items, onOpen }: { items: RecentOutcome[]; onOpen: (id: string) => void }) {
  return (
    <details className="recent" open>
      <summary>Recent outcomes</summary>
      <ul>
        {items.map((r) => (
          <li key={r.call_id}>
            <button className="link" onClick={() => onOpen(r.lead_id)} title="Open this lead to check or change the outcome">
              {r.name || '(no name)'}
            </button>
            <span className="muted"> · {r.label} · {fmtRelative(r.entered_at)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}
