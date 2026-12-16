import { useEffect, useRef, useState } from 'react';
import { useApp } from '../App';
import { fmtDateTime } from '../api';
import { clearNotes, markAllRead, useNotes, type Note } from '../notifications';

// The bell in the top bar: every notification in full (notifications.ts), newest first. Opening it marks them read;
// one about a lead opens that lead.

const KIND: Record<Note['kind'], string> = { call: 'Phone', missed: 'Missed call', due: 'Coming up', error: 'Problem' };

export function NotificationsBell() {
  const { openLead } = useApp();
  const notes = useNotes();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const unread = notes.filter((n) => !n.read).length;
  useEffect(() => {
    if (!open) return;
    markAllRead();
    const away = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <div className="notes-bell" ref={box}>
      <button type="button" className={`bell${unread ? ' has-new' : ''}`} aria-label={`Notifications${unread ? ` (${unread} new)` : ''}`} aria-expanded={open}
        onClick={() => setOpen((o) => !o)}>
        <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z" /></svg>
        {unread > 0 && <span className="count">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="notes-panel" role="dialog" aria-label="Notifications">
          <header className="row">
            <b>Notifications</b>
            <span className="grow" />
            {notes.length > 0 && <button type="button" className="btn small" onClick={clearNotes}>Clear all</button>}
          </header>
          {notes.length === 0 ? <div className="empty">Nothing yet.</div> : (
            <ul>
              {notes.map((n) => (
                <li key={n.id} className={`note k-${n.kind}`}>
                  <div className="meta"><span className="kind">{KIND[n.kind]}</span> · {fmtDateTime(new Date(n.at).toISOString())}</div>
                  {n.leadId
                    ? <button type="button" className="link text" onClick={() => { openLead(n.leadId!); setOpen(false); }}>{n.text}</button>
                    : <div className="text">{n.text}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
