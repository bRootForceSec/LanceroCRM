import { useSyncExternalStore } from 'react';
import { getStoredJson, setStoredJson } from './storage';

// Notifications (the bell in the top bar): call bar problems in full, calls that didn't go through, missed calls and
// voicemails, callbacks and appointments coming up, and error messages that would otherwise vanish. Kept on this
// computer, newest first, the last 100.

export interface Note {
  id: string;
  at: number;
  text: string;
  kind: 'call' | 'missed' | 'due' | 'error';
  leadId: string | null;
  read: boolean;
}

const KEY = 'mpcrm.notifications';
const MAX = 100;
let notes: Note[] = getStoredJson<Note[]>(KEY) ?? [];
const subs = new Set<() => void>();
function save(next: Note[]) {
  notes = next.slice(0, MAX);
  setStoredJson(KEY, notes);
  for (const f of subs) f();
}

/** Adds a notification. The same text again within a minute (a repeated error) isn't added twice. */
export function notify(text: string, kind: Note['kind'], leadId: string | null = null) {
  const now = Date.now();
  if (notes.some((n) => n.text === text && now - n.at < 60_000)) return;
  save([{ id: `${now}-${Math.random().toString(36).slice(2, 8)}`, at: now, text, kind, leadId, read: false }, ...notes]);
}
export const markAllRead = () => save(notes.map((n) => (n.read ? n : { ...n, read: true })));
export const clearNotes = () => save([]);

export function useNotes(): Note[] {
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => notes);
}
