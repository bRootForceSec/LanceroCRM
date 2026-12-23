import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { callbackFields, fromWall } from '../when';
import { api, fmtDateTime, fmtLeadAge, fmtPhone, fmtRelative, localTime, type LeadDetail, type CallListItem, type CallListResponse, type ListRefill } from '../api';
import { describeBy } from '../../shared/leadEvents';
import { useApp } from '../App';
import { ApptBadge, LeadSummary, CallHistory, Notes, copyCalendarTag, leadNumbers, toggleCalledBack } from '../components/LeadDetails';
import { blockNumbers } from '../components/CallsIn';
import { EditLead } from '../components/EditLead';
import { SourcePage } from '../components/SourcePage';
import { FunnelButton } from '../components/Funnel';
import { CALL_LIST_CHANGED, ClearListDialog, LoadListDialog, SaveAsDialog, suggestListName } from '../components/CallListDialogs';
import { isAction, isTyping, keyLabel, type KeyMap } from '../shortcuts';
import { getStored, getStoredJson, setStored, setStoredJson } from '../storage';
import { LogCall, type Attempt, type FormValues, type Saved } from './LogCall';
import { CallerLookup, EveryButton, Recent, UNDO_MS, UndoBar } from './CallingPanels';
import { hourWords, outsideCallingHours, STARTER_BEST_TIME } from '../../shared/bestTime';
import { sheetBlocks, type SheetBlockId } from '../../shared/sheetLayout';
import { NewNumberDialog } from '../components/NewNumber';
import { phone } from '../phone';

const SELECTED_KEY = 'mpcrm.selectedLead';
/** A lead opened outside the list (looked up for an incoming call, or from Today), and where to go back to. */
export const OPENED_KEY = 'mpcrm.openedLead';

const freshAttempt = (): Attempt => ({ dials: 1, timerStart: null, dialedAt: null, to: null, shownAt: Date.now(), dialIds: [] });

/** A lead on your call list. The list is kept by the app; it only changes when you add, skip, remove or clear. */
type WorkItem = CallListItem;

interface Opened {
  leadId: string;
  /** The list lead you were on, to go back to after the call. */
  backTo: string | null;
}

function loadOpened(): Opened | null {
  const o = getStoredJson<Opened>(OPENED_KEY);
  return o && typeof o.leadId === 'string' ? o : null;
}

export function CallingPage() {
  const { toast, keys, calling, bumpStats, meta } = useApp();
  const settings = calling?.settings;
  const { go } = useApp();
  const [list, setListState] = useState<CallListResponse | null>(null);
  const [selected, setSelected] = useState<string | null>(getStored(SELECTED_KEY));
  const [opened, setOpenedState] = useState<Opened | null>(loadOpened);
  const setOpened = (o: Opened | null) => {
    setOpenedState(o);
    setStored(OPENED_KEY, o ? JSON.stringify(o) : null);
  };
  const lookupRef = useRef<HTMLInputElement>(null);
  const [detail, setDetail] = useState<LeadDetail | null>(null);
  // Your calling hours (Settings → Calling), in the lead's own time. Outside them the lead shows a warning, isn't
  // dialed on its own, and Dial asks once for that lead.
  const hours = calling?.settings.best_time ?? STARTER_BEST_TIME;
  const lateFor = useCallback((d: LeadDetail) => !!d.lead.time_zone && outsideCallingHours(d.lead.time_zone, new Date(), hours), [hours]);
  const lateAsked = useRef<string | null>(null);
  const [attempt, setAttempt] = useState<Attempt>(freshAttempt);
  const [restore, setRestore] = useState<{ leadId: string; values: FormValues; n: number } | null>(null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [editing, setEditing] = useState(false);
  /** Picking a text for the lead on screen (T). */
  /** New number open; `bought` counts numbers bought here, so the buttons start again on the new caller ID. */
  const [newNumber, setNewNumber] = useState(false);
  const [bought, setBought] = useState(0);
  const [listDialog, setListDialog] = useState<'clear' | 'load' | 'save_as' | null>(null);
  // "Every button" for this lead: the ones whose condition is false for it show too.
  const [allFor, setAllFor] = useState<string | null>(null);
  const showAll = !!detail && allFor === detail.lead.id;
  const toggleAll = () => detail && setAllFor(showAll ? null : detail.lead.id);
  const listRef = useRef<HTMLUListElement>(null);
  const leadBodyRef = useRef<HTMLDivElement>(null);
  /** Calling from the computer: the lead's number picked with A / D (each lead starts on its first working one). */
  const [pickedNum, setPickedNum] = useState<{ leadId: string; i: number } | null>(null);
  /** Dialing a flagged number: the "continue?" popup, answered with Enter / Y or N. */
  const [flagAsk, setFlagAsk] = useState<{ e164: string; why: string; answer: (ok: boolean) => void } | null>(null);
  /** The caller ID picked under the buttons, which a call from the computer goes out from. */
  const callerIdRef = useRef<string | null>(null);

  /** Local change shown at once (a lead just worked), until the list comes back from the app. */
  const updateList = useCallback((f: (items: WorkItem[]) => WorkItem[]) => {
    setListState((l) => (l ? { ...l, items: f(l.items) } : l));
  }, []);

  const select = (id: string | null) => {
    setSelected(id);
    setStored(SELECTED_KEY, id);
  };

  const loadList = useCallback(async () => {
    try {
      setListState(await api.get<CallListResponse>('/call-list', { tz: Intl.DateTimeFormat().resolvedOptions().timeZone }));
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }, [toast]);
  useEffect(() => void loadList(), [loadList]);
  // The list ran out and your rules will fill it: look every minute, so leads show up when they're ready.
  const waiting = !!list?.refill;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => void loadList(), 60_000);
    return () => clearInterval(t);
  }, [waiting, loadList]);
  useEffect(() => {
    const on = () => void loadList();
    window.addEventListener(CALL_LIST_CHANGED, on);
    return () => window.removeEventListener(CALL_LIST_CHANGED, on);
  }, [loadList]);

  const clearWorked = async () => {
    try {
      const r = await api.post<{ removed: number }>('/call-list/clear-worked', {});
      toast(`Cleared ${r.removed} worked lead${r.removed === 1 ? '' : 's'}`);
      await loadList();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  /** After the whole list changed (cleared or a saved list loaded): start again at the top. */
  const afterSwap = async () => {
    setListDialog(null);
    setOpened(null);
    const l = await api.get<CallListResponse>('/call-list', { tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
    setListState(l);
    select(l.items.find((i) => !i.done)?.lead_id ?? l.items[0]?.lead_id ?? null);
  };

  const clearList = async (saveAs: string | null) => {
    try {
      const r = await api.post<{ removed: number; saved: { name: string } | null }>('/call-list/clear', { save_as: saveAs });
      toast(r.saved ? `Call list cleared. "${r.saved.name}" is saved.` : `Call list cleared (${r.removed} lead${r.removed === 1 ? '' : 's'})`);
      await afterSwap();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const loadSaved = async (id: string, saveCurrentAs: string | null) => {
    try {
      const name = list?.saved_lists.find((l) => l.id === id)?.name ?? 'list';
      const r = await api.post<{ loaded: number; saved: { name: string } | null }>(`/saved-lists/${id}/load`, { save_current_as: saveCurrentAs });
      toast(`Loaded "${name}" (${r.loaded} lead${r.loaded === 1 ? '' : 's'})${r.saved ? `. "${r.saved.name}" is saved.` : ''}`);
      await afterSwap();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  /** Save: writes over the saved list this is; a list that isn't saved yet asks for a name first. */
  const saveList = async () => {
    if (!list?.saved_list_id) return setListDialog('save_as');
    try {
      const r = await api.post<{ saved: { name: string } }>('/call-list/save', {});
      toast(`Saved "${r.saved.name}"`);
      await loadList();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const saveListAs = async (name: string) => {
    try {
      const r = await api.post<{ saved: { name: string } }>('/call-list/save-as', { name });
      toast(`Saved as "${r.saved.name}"`);
      setListDialog(null);
      await loadList();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const deleteSaved = async (id: string) => {
    try {
      await api.del(`/saved-lists/${id}`);
      await loadList();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  const remove = async (id: string) => {
    try {
      await api.del(`/call-list/${id}`);
      if (selected === id) {
        const n = items.find((i) => i.lead_id !== id && !i.done);
        select(n?.lead_id ?? null);
      }
      await loadList();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };

  // Only the newest request counts: a slower answer for the lead shown before must not replace the one picked since
  // (a lead link opens a lead while the last one is still loading).
  const detailFor = useRef<string | null>(null);
  const loadDetail = useCallback(async (id: string | null) => {
    detailFor.current = id;
    if (!id) return setDetail(null);
    try {
      const d = await api.get<LeadDetail>(`/leads/${id}`);
      if (detailFor.current === id) setDetail(d);
    } catch {
      if (detailFor.current !== id) return;
      setDetail(null);
      setSelected(null);
      setStored(SELECTED_KEY, null);
      if (loadOpened()?.leadId === id) {
        setOpenedState(null);
        setStored(OPENED_KEY, null);
      }
    }
  }, []);
  useEffect(() => void loadDetail(selected), [selected, loadDetail]);

  // The window title names the open lead (LanceroCRM - Smith), so the right window is easy to find.
  const lastName = detail?.lead.id === selected ? (detail?.lead.last_name as string | null | undefined)?.trim() : null;
  useEffect(() => {
    const was = document.title;
    if (lastName) document.title = `LanceroCRM - ${lastName}`;
    return () => {
      document.title = was;
    };
  }, [lastName]);

  // A new lead starts a new attempt, unless an undo is putting the last one back.
  useEffect(() => {
    if (restore && restore.leadId === selected) return;
    setRestore(null);
    setAttempt(freshAttempt());
    // Keep the selected lead in view as you move with the arrow keys.
    listRef.current?.querySelector(`[data-lead="${selected}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  // Each lead opens at the top of its sheet, not where the last one was scrolled to (or the page, when it's stacked).
  const shownLead = detail?.lead.id;
  useLayoutEffect(() => {
    const body = leadBodyRef.current;
    if (!shownLead || !body) return;
    body.scrollTop = 0;
    const page = body.closest<HTMLElement>('.calling');
    if (page) page.scrollTop = 0;
  }, [shownLead]);

  /** Shows a lead (looked up for an incoming call, or from Today) without touching your list. */
  const openOutside = useCallback((id: string) => {
    setOpenedState((o) => {
      // Already off on a looked-up lead: keep the list lead you started from.
      const backTo = o && o.leadId === selected ? o.backTo : selected;
      const next = { leadId: id, backTo: backTo === id ? o?.backTo ?? null : backTo };
      setStoredJson(OPENED_KEY, next);
      return next;
    });
    select(id);
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  // Opened from the Today page or a callback alert while the Calling page is already showing.
  useEffect(() => {
    const f = (e: Event) => {
      openOutside((e as CustomEvent<string>).detail);
    };
    window.addEventListener('mpcrm:open-lead', f);
    return () => window.removeEventListener('mpcrm:open-lead', f);
  }, [openOutside]);

  // Best time first and your order are worked in that order too: "next" and the start of the list follow it.
  const items = useMemo(() => list?.items ?? [], [list]);
  const idx = items.findIndex((i) => i.lead_id === selected);
  /** The lead on screen was opened on purpose outside the list (or is a looked-up lead that is also in it). */
  const outside = !!selected && opened?.leadId === selected;
  // Nothing selected yet (first visit, or the lead left the list): start at the top.
  useEffect(() => {
    if (list && (!selected || (!list.items.some((i) => i.lead_id === selected) && !outside)) && !detail) {
      const first = items.find((i) => !i.done) ?? items[0];
      if (first) select(first.lead_id);
    }
  }, [list]); // eslint-disable-line react-hooks/exhaustive-deps
  const left = items.filter((i) => !i.done).length;

  /** Picking a lead in the list ends a lookup. */
  const pick = (id: string) => {
    if (opened) setOpened(null);
    select(id);
  };

  /** Back to the list lead you were on before the lookup (or the next one to call). */
  const backToList = () => {
    const back = opened?.backTo && items.some((i) => i.lead_id === opened.backTo) ? opened.backTo : null;
    setOpened(null);
    const to = back ?? items.find((i) => !i.done && i.lead_id !== selected)?.lead_id ?? items[0]?.lead_id ?? null;
    select(to);
  };

  /** The next lead you haven't worked yet, below the current one first. */
  const nextUnworked = useCallback(
    (from = idx) => {
      const after = items.slice(from + 1).find((i) => !i.done);
      return after ?? items.slice(0, Math.max(0, from)).find((i) => !i.done) ?? null;
    },
    [items, idx],
  );

  const goNext = useCallback(() => {
    const n = nextUnworked();
    if (n) pick(n.lead_id);
    else toast('You\'ve worked the whole list. Clear the worked leads, or add more from Leads.');
  }, [nextUnworked, toast, settings, opened]); // eslint-disable-line react-hooks/exhaustive-deps

  const move = useCallback(
    (step: 1 | -1) => {
      if (!items.length) return;
      const i = idx < 0 ? 0 : Math.min(items.length - 1, Math.max(0, idx + step));
      pick(items[i]!.lead_id);
    },
    [items, idx, opened], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const markDone = (leadId: string, done: WorkItem['done']) =>
    // The dials add up over every call saved on the lead here (the server counts them the same way).
    updateList((xs) => xs.map((i) => (i.lead_id === leadId ? { ...i, done: done && { ...done, dials: done.dials + (i.done?.dials ?? 0) } } : i)));

  /** Skip: the lead goes to the bottom of the list and you move on to the next one. */
  const skip = useCallback(async () => {
    if (!selected) return;
    if (idx < 0) return backToList();
    const n = nextUnworked();
    try {
      await api.post(`/call-list/${selected}/skip`, {});
    } catch (e: any) {
      toast(`Couldn't skip: ${e.message}`, 'error');
      return;
    }
    if (n && n.lead_id !== selected) pick(n.lead_id);
    await loadList();
  }, [selected, idx, nextUnworked, toast, loadList]); // eslint-disable-line react-hooks/exhaustive-deps

  const dial = useCallback(
    async (e164: string | null | undefined) => {
      if (!e164) return;
      // Outside your calling hours where the lead is: asks once per lead each time you open it.
      if (detail && lateFor(detail) && lateAsked.current !== detail.lead.id) {
        if (!window.confirm(`It's ${localTime(detail.lead.time_zone)} for this lead, outside your calling hours (${hourWords(hours.from_hour)} to ${hourWords(hours.to_hour)} their time). Dial anyway?`)) return;
        lateAsked.current = detail.lead.id;
      }
      // A number ruled out on this lead (a bad number, or another lead's): asks first, and calls it anyway on yes.
      const flagged: string[] = detail?.state?.blocked_phones_json ? JSON.parse(detail.state.blocked_phones_json) : [];
      if (flagged.includes(e164)) {
        const why = detail?.state?.block_reason?.replace(/; calling the other number$/, '') || 'marked as a bad number';
        const ok = await new Promise<boolean>((answer) => setFlagAsk({ e164, why, answer }));
        setFlagAsk(null);
        if (!ok) return;
      }
      const never = detail?.never_dial;
      if (never && detail) {
        const who = [detail.lead.first_name, detail.lead.last_name].filter(Boolean).join(' ') || 'This lead';
        if (!window.confirm(`${who} is marked never dial (${never.tag}). Dial anyway?`)) return;
        // Noted on the lead; the dial goes ahead either way.
        api.post(`/leads/${detail.lead.id}/dialed-anyway`, {}).catch((e: Error) => toast(`Couldn't note the dial on the lead: ${e.message}`, 'error'));
      }
      const method = settings?.dial_method ?? 'copy';
      // From the computer: Call just calls (again and again, if you like). Each dial counts, and ring and talk time
      // come from the call itself, so there's no timer.
      if (method === 'computer') {
        if (!detail) return;
        const leadId = detail.lead.id;
        try {
          const name = [detail.lead.first_name, detail.lead.last_name].filter(Boolean).join(' ') || null;
          const dialId = await phone.dial(leadId, e164, callerIdRef.current, name);
          setAttempt((a) => ({ ...a, to: e164, dialedAt: a.dialedAt ?? Date.now(), dials: a.dialIds.length ? a.dials + 1 : a.dials, dialIds: [...a.dialIds, dialId] }));
        } catch (e: any) {
          toast(`Couldn't call: ${e.message}`, 'error');
        }
        return;
      }
      setAttempt((a) => ({ ...a, to: e164, dialedAt: a.dialedAt ?? Date.now() }));
      const copy = async () => {
        try {
          await navigator.clipboard.writeText(e164.replace(/^\+1/, ''));
          toast(`Copied ${fmtPhone(e164)}`);
        } catch {
          toast('Could not copy; select the number instead', 'error');
        }
      };
      await copy();
    },
    [settings, toast, detail, lateFor, hours],
  );

  /** Takes back the last saved call: back to that lead, outcome removed, your entries put back to fix. */
  const undo = useCallback(async () => {
    if (!saved || Date.now() - saved.at > UNDO_MS) return;
    const s = saved;
    setSaved(null);
    try {
      const r = await api.post<{
        lead_id: string; outcome_code: string | null; button_id: string | null; callback_due_at: string | null; callback_any_time: boolean; do_not_call: boolean; left_voicemail: boolean;
        dial_count: number; talk_seconds: number | null; lead_seconds: number | null; from_number_id: string | null; note: string | null;
        appointment_for: string | null;
        dialed_at: string | null;
        objections: string[];
        dial_ids: string[];
      }>(`/calls/${s.callId}/void`, { reason: 'undo' });
      const appt = r.appointment_for ? fromWall(r.appointment_for) : null;
      const cb = appt ? callbackFields(appt.at.toISOString(), appt.anyTime, s.tz) : callbackFields(r.callback_due_at, r.callback_any_time, s.tz);
      setRestore({
        leadId: s.leadId,
        n: Date.now(),
        values: {
          button: r.button_id ?? r.outcome_code,
          day: cb.day,
          time: cb.time,
          minutes: r.talk_seconds ? String(Math.round(r.talk_seconds / 60)) : '',
          note: r.note ?? '',
          numberId: r.from_number_id,
          doNotCall: r.do_not_call,
          leftVoicemail: r.left_voicemail,
          objections: r.objections,
        },
      });
      // The clock on this lead carries on from where it was when you saved.
      setAttempt({ dials: r.dial_count, timerStart: null, dialedAt: r.dialed_at ? Date.parse(r.dialed_at) : null, to: null, shownAt: Date.now() - (r.lead_seconds ?? 0) * 1000, dialIds: r.dial_ids ?? [] });
      markDone(s.leadId, null);
      void loadList();
      // A looked-up lead outside the list comes back as one, so the list stays as it is.
      if (!items.some((i) => i.lead_id === s.leadId)) setOpened({ leadId: s.leadId, backTo: selected });
      select(s.leadId);
      toast(`Undone. Pick the right outcome for ${s.name}.`);
      bumpStats();
      await loadDetail(s.leadId);
    } catch (e: any) {
      toast(e.message, 'error');
    }
  }, [saved, toast, bumpStats, loadDetail, items, selected, keys]); // eslint-disable-line react-hooks/exhaustive-deps

  const modalOpen = editing || !!listDialog || newNumber || !!flagAsk;
  /** The lead on screen is the one selected. Just after you move on, keys that act on a lead wait for it to load. */
  const ready = !!detail && detail.lead.id === selected;
  const computer = settings?.dial_method === 'computer';
  const activePhone = detail ? detail.state?.active_phone_e164 ?? detail.lead.phone_e164 : null;
  // Calling from the computer, A / D (or the arrows) pick which of the lead's numbers C calls.
  const nums = useMemo(() => (detail ? leadNumbers(detail) : []), [detail]);
  const numIdx = detail && pickedNum?.leadId === detail.lead.id && pickedNum.i < nums.length ? pickedNum.i : Math.max(0, nums.indexOf(activePhone ?? ''));
  const phoneNow = computer && nums.length ? nums[numIdx]! : activePhone;
  const cycle = (step: 1 | -1) => detail && nums.length > 1 && setPickedNum({ leadId: detail.lead.id, i: (numIdx + step + nums.length) % nums.length });
  // The call bar's Call button (on every page) calls the lead on screen here.
  const targetId = ready && computer ? detail.lead.id : null;
  const targetName = detail ? [detail.lead.first_name, detail.lead.last_name].filter(Boolean).join(' ') || null : null;
  useEffect(() => {
    phone.setTarget(targetId && phoneNow ? { leadId: targetId, name: targetName, number: phoneNow, call: () => void dial(phoneNow), newNumber: () => setNewNumber(true) } : null);
  }, [targetId, targetName, phoneNow, dial]);
  useEffect(() => () => phone.setTarget(null), []);
  /** The "called me back" mark changed: shown at once on the lead and its list row. */
  const calledBack = useCallback((leadId: string, at: string | null) => {
    setDetail((d) => (d && d.lead.id === leadId ? { ...d, called_back_at: at } : d));
    updateList((xs) => xs.map((i) => (i.lead_id === leadId ? { ...i, called_back_at: at } : i)));
  }, [updateList]);

  // Layout effect, so the keys act on the lead you can see as soon as it's on screen.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalOpen || isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      const act = (a: Parameters<typeof isAction>[1]) => isAction(keys, a, e);
      const leadKey = ['dial', 'dials_up', 'dials_down', 'note', 'edit', 'skip', 'block'].some((a) => act(a as Parameters<typeof isAction>[1]));
      if (leadKey && !ready) { e.preventDefault(); return; }
      if (act('list_down')) { e.preventDefault(); move(1); }
      else if (act('list_up')) { e.preventDefault(); move(-1); }
      else if (act('next')) { e.preventDefault(); goNext(); }
      else if (act('skip')) { e.preventDefault(); void skip(); }
      else if (act('search')) { e.preventDefault(); lookupRef.current?.focus(); }
      else if (act('lookup')) { e.preventDefault(); lookupRef.current?.focus(); }
      else if (act('note')) { e.preventDefault(); document.getElementById('note-input')?.focus(); }
      // C again while on a call hangs up: one key to call and to end it.
      else if (act('dial')) { e.preventDefault(); if (phone.live()) phone.hangup(); else void dial(phoneNow); }
      // Calling from the computer, the count is the dials really placed, so these keys pick the lead's number instead.
      else if (act('dials_up')) { e.preventDefault(); if (computer) cycle(1); else setAttempt((a) => ({ ...a, dials: a.dials + 1 })); }
      else if (act('dials_down')) { e.preventDefault(); if (computer) cycle(-1); else setAttempt((a) => ({ ...a, dials: Math.max(1, a.dials - 1) })); }
      else if (act('block')) { if (detail) { e.preventDefault(); void blockNumbers(leadNumbers(detail), [detail.lead.first_name, detail.lead.last_name].filter(Boolean).join(' ') || null, toast); } }
      else if (act('undo')) { e.preventDefault(); void undo(); }
      else if (act('hangup')) { if (phone.live()) { e.preventDefault(); phone.hangup(); } }
      else if (act('mute')) { if (phone.live()) { e.preventDefault(); phone.toggleMute(); } }
      else if (act('edit')) { if (detail) { e.preventDefault(); setEditing(true); } }
      else if (act('called_back')) { if (ready && detail && !computer) { e.preventDefault(); void toggleCalledBack(detail, toast).then((at) => calledBack(detail.lead.id, at)); } }
      else if (act('copy_tag')) { if (detail) { e.preventDefault(); void copyCalendarTag(detail.lead, toast); } }
      else if (act('switch_mode')) { if (ready && detail && !computer) { e.preventDefault(); toggleAll(); } }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keys, move, goNext, skip, dial, undo, detail, modalOpen, ready, phoneNow, nums, numIdx, toast, calledBack, showAll, computer, settings]); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshDetail = async () => {
    await Promise.all([loadDetail(selected), loadList()]);
  };

  // Enter saves and moves straight on; the undo bar (or Z) brings you back.
  const onSaved = async (s: Saved) => {
    setSaved(s);
    // Back on the lead's first working number (a Bad number just saved moves it on to the next one).
    setPickedNum(null);
    // Run it now: same lead (its appointment buttons show now it has one), timer started again for the presentation.
    if (s.onTheSpot) {
      setRestore(null);
      setAttempt((a) => ({ ...freshAttempt(), to: a.to }));
      bumpStats();
      markDone(s.leadId, { label: s.label, dials: s.dials });
      await refreshDetail();
      return;
    }
    setAllFor(null);
    setRestore(null);
    setAttempt(freshAttempt());
    bumpStats();
    markDone(s.leadId, { label: s.label, dials: s.dials });
    // A looked-up lead (an incoming call): back to where you were in the list, nothing sent to the phone.
    if (opened?.leadId === s.leadId) {
      backToList();
      void loadList();
      return;
    }
    // You stay on the lead after saving (N or the list moves you on).
    await refreshDetail();
    void loadList();
  };

  const current = { count: items.length, savedName: list?.saved_list_id ? list.name : null, unsaved: !!list?.unsaved };
  const k = (a: keyof KeyMap['actions']) => keyLabel(keys.actions[a]?.[0] ?? '');
  const dialLabel = settings?.dial_method === 'computer' ? 'Call' : 'Copy number';

  return (
    <div className="calling">
      <FunnelButton />
      <section className="panel queue-panel" aria-label="Queue">
        <header>
          <div className="row list-head">
            <span><b>{left}</b> to call · {items.length - left} done</span>
            {items.length - left > 0 && (
              <button className="btn small" onClick={() => void clearWorked()} title="Take the worked leads off the list. Their calls stay in Call history.">
                Clear worked
              </button>
            )}
            <button className="btn small" onClick={() => go('leads')} title="Pick leads to call on the Leads page">Add leads</button>
          </div>
          <div className="row list-head">
            <span className="list-name">
              {list?.name ? <>List: <b>{list.name}</b></> : items.length > 0 ? 'Unsaved list' : null}
              {list?.name && list.unsaved && <span className="unsaved" title="Changes since you last saved this list"> · not saved</span>}
            </span>
            <span className="row" style={{ gap: 4 }} role="group" aria-label="Call list">
              {items.length > 0 && (
                <>
                  <button
                    className="btn small"
                    onClick={() => void saveList()}
                    disabled={!list?.unsaved}
                    title={list?.unsaved ? (list.saved_list_id ? `Save the changes to "${list.name}"` : 'Save this list under a name, to load again later') : 'Saved, nothing has changed'}
                  >
                    {list?.unsaved ? 'Save' : 'Saved'}
                  </button>
                  <button className="btn small" onClick={() => setListDialog('save_as')} title="Save this list under a new name (or replace a saved one)">Save as…</button>
                </>
              )}
              <button className="btn small" onClick={() => setListDialog('load')} title="Load a list you saved">
                Load…{list?.saved_lists.length ? ` (${list.saved_lists.length})` : ''}
              </button>
              {items.length > 0 && (
                <button className="btn small" onClick={() => setListDialog('clear')} title="Empty the call list (saving it first if it has changes)">
                  Clear list
                </button>
              )}
            </span>
          </div>
        </header>
        {listDialog === 'clear' && (
          <ClearListDialog
            title={`Clear the call list (${items.length} lead${items.length === 1 ? '' : 's'})?`}
            confirmLabel="Clear list"
            current={current}
            defaultName={suggestListName(items, list?.name ?? null)}
            onConfirm={clearList}
            onCancel={() => setListDialog(null)}
          />
        )}
        {listDialog === 'save_as' && list && (
          <SaveAsDialog lists={list.saved_lists} defaultName={suggestListName(items, list.name)} onSave={saveListAs} onCancel={() => setListDialog(null)} />
        )}
        {listDialog === 'load' && list && (
          <LoadListDialog
            lists={list.saved_lists}
            current={{ ...current, savedId: list.saved_list_id }}
            defaultName={suggestListName(items, list.name)}
            onLoad={loadSaved}
            onDelete={deleteSaved}
            onClose={() => setListDialog(null)}
          />
        )}
        <div className="body">
          {list && items.length > 0 && left === 0 && (
            <div className="list-done" role="status">
              <b>List done.</b> Every lead on it has been worked.
              {list.refill && <RefillNote refill={list.refill} />}
              <button className="btn small primary" onClick={() => void clearWorked()}>Clear worked leads</button>
            </div>
          )}
          {!list ? null : items.length === 0 ? (
            <div className="empty">
              Your call list is empty.
              {list.refill && <div className="help"><RefillNote refill={list.refill} /></div>}
              <div className="help">Pick leads on the Leads page, or import a file. New imports go straight onto this list.</div>
              <div className="row" style={{ justifyContent: 'center', marginTop: 8 }}>
                <button className="btn small primary" onClick={() => go('leads')}>Go to Leads</button>
                <button className="btn small" onClick={() => go('import')}>Import leads</button>
              </div>
            </div>
          ) : (
            <ul className="queue-list" ref={listRef}>
              {items.map((i) => (
                <li
                  key={i.lead_id}
                  data-lead={i.lead_id}
                  className={`${selected === i.lead_id ? 'selected' : ''} ${i.done ? 'done' : ''}`}
                  onClick={() => pick(i.lead_id)}
                >
                  <span className="name">{i.name}</span>
                  <span className="row" style={{ gap: 4 }}>
                    {!i.done && i.appt_result && i.appt_result !== 'not_set' && <ApptBadge result={i.appt_result} />}
                    {i.called_back_at && <span className="badge called-back" title={`Called you back ${fmtDateTime(i.called_back_at)}`}>✓ called back</span>}
                    {i.done ? (
                      <span className="badge done" title={`${i.done.label}, ${i.done.dials} dial${i.done.dials === 1 ? '' : 's'}`}>{i.done.label}, {i.done.dials}x</span>
                    ) : i.status === 'callback' ? (
                      <span className="badge callback" title="A callback you set for this lead">{i.callback_due_at ? `callback ${fmtDateTime(i.callback_due_at)}` : 'callback'}</span>
                    ) : i.attempts_total === 0 ? (
                      <span className="badge new">new</span>
                    ) : null}
                    <button
                      className="icon-btn"
                      title="Take this lead off the list"
                      aria-label={`Remove ${i.name} from the list`}
                      onClick={(e) => { e.stopPropagation(); void remove(i.lead_id); }}
                    >×</button>
                  </span>
                  <span className="sub">
                    {fmtPhone(i.phone_e164)} · {i.county ? `${i.county} Co.` : i.state ?? '?'}{i.callin_at ? ` · ${fmtLeadAge(i.callin_at)}` : ''} · {i.attempts_total ? `${i.attempts_total} attempt${i.attempts_total > 1 ? 's' : ''}, last ${fmtRelative(i.last_call_at)}` : 'never called'}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {list && list.recent.length > 0 && <Recent items={list.recent} onOpen={openOutside} />}
        </div>
        <header style={{ borderTop: '1px solid var(--border)', borderBottom: 0 }}>
          <span className="help">
            <kbd>{k('list_up')}</kbd><kbd>{k('list_down')}</kbd> move <kbd>{k('skip')}</kbd> skip to the bottom <kbd>{k('dial')}</kbd> {dialLabel.toLowerCase()}{' '}
            <kbd>{k('dials_down')}</kbd><kbd>{k('dials_up')}</kbd> {computer ? 'their other numbers' : 'dials'} <kbd>Enter</kbd> save <kbd>{k('undo')}</kbd> undo <kbd>{k('note')}</kbd> note{' '}
            <kbd>{k('edit')}</kbd> edit {!computer && <><kbd>{k('switch_mode')}</kbd> every button </>}<kbd>{k('lookup')}</kbd> look up a caller {!computer && <><kbd>{k('called_back')}</kbd> called me back </>}<kbd>{k('block')}</kbd> block <kbd>{k('copy_tag')}</kbd> copy for calendar
          </span>
        </header>
      </section>

      <section className="panel lead-panel" aria-label="Current lead">
        <header>
          <CallerLookup inputRef={lookupRef} hotkey={k('lookup')} onOpen={openOutside} />
          {detail && !computer && <EveryButton on={showAll} onChange={toggleAll} hotkey={k('switch_mode')} />}
        </header>
        <div className="body" ref={leadBodyRef}>
          {saved && <UndoBar saved={saved} undoKey={k('undo')} onUndo={undo} onExpire={() => setSaved(null)} onOpen={(id) => (items.some((i) => i.lead_id === id) ? pick(id) : openOutside(id))} />}
          {flagAsk && <FlaggedAsk e164={flagAsk.e164} why={flagAsk.why} onAnswer={flagAsk.answer} />}
          {detail && (outside || idx < 0) && detail.lead.id === selected && (
            <div className="lookup-bar" role="status">
              {idx < 0 ? 'Not in your calling list.' : 'Looked up. It\'s also in your list.'} Your list on the left is unchanged.
              <button className="btn small" onClick={backToList}>Back to list</button>
            </div>
          )}
          {newNumber && (
            <NewNumberDialog
              replaces={meta?.numbers.find((n) => n.id === callerIdRef.current) ?? null}
              onDone={() => { setNewNumber(false); setBought((b) => b + 1); }}
              onClose={() => setNewNumber(false)}
            />
          )}
          {!detail ? (
            <div className="empty">Select a lead from the list, or import leads first.</div>
          ) : (
            <>
              {detail.never_dial && (
                <div className="never-dial" role="alert">
                  Do not call: marked {detail.never_dial.tag}{detail.never_dial.at ? ` on ${fmtDateTime(detail.never_dial.at)}` : ''}
                  {detail.never_dial.source ? ` ${describeBy(detail.never_dial.source, detail.never_dial.source_name)}` : ''}. Dialing asks first.
                </div>
              )}
              {lateFor(detail) && (
                <div className="never-dial" role="alert">
                  It's {localTime(detail.lead.time_zone)} for this lead, outside your calling hours ({hourWords(hours.from_hour)} to {hourWords(hours.to_hour)} their time). Dialing asks first.
                </div>
              )}
              {(() => {
                // The blocks in their order; calls next to notes share a row, as they always have. Tags aren't shown:
                // the lists a lead is in show by its name instead.
                const order = sheetBlocks(calling?.settings.sheet).filter((b) => b.shown).map((b) => b.id);
                const after = (id: SheetBlockId) => order[order.indexOf(id) + 1];
                const sheet = calling?.settings.sheet;
                const callsBox = <div><h3>Calls</h3><CallHistory calls={detail.calls} callsIn={detail.calls_in} onChange={refreshDetail} limit={sheet?.calls_shown ?? 0} /></div>;
                const notesBox = <div><h3>Notes</h3><Notes key={detail.lead.id} d={detail} onChange={refreshDetail} rows={sheet?.notes_rows} /></div>;
                return order.map((id) => {
                  switch (id) {
                    case 'lead':
                      return <LeadSummary key={id} d={detail} onDial={dial} dialLabel={dialLabel} dialKey={k('dial')} onEdit={() => setEditing(true)} editKey={k('edit')}
                        picked={computer && phoneNow ? { e164: phoneNow, n: numIdx + 1, of: nums.length, keys: `${k('dials_down')} / ${k('dials_up')}` } : null} blockKey={k('block')}
                        calledBackKey={k('called_back')} tagKey={k('copy_tag')} onCalledBack={computer ? null : (at) => calledBack(detail.lead.id, at)} onNeverDial={refreshDetail} sheet={sheet} />;
                    case 'tags':
                      return null;
                    case 'outcome':
                      return (
                        <LogCall
                          key={`${detail.lead.id}-${restore?.leadId === detail.lead.id ? restore.n : 0}-${bought}`}
                          d={detail}
                          showAll={showAll}
                          onToggleAll={toggleAll}
                          attempt={attempt}
                          setDials={(n) => setAttempt((a) => ({ ...a, dials: Math.max(1, n) }))}
                          resetTimer={() => setAttempt((a) => ({ ...a, timerStart: null }))}
                          restore={restore?.leadId === detail.lead.id ? restore.values : null}
                          active={ready}
                          onSaved={onSaved}
                          onRefresh={refreshDetail}
                          dialCounter={sheet?.dial_counter ?? true}
                          callerId={sheet?.caller_id ?? true}
                          onCallerId={(id) => { callerIdRef.current = id; }}
                          popup={settings?.dial_method === 'computer'}
                        />
                      );
                    case 'calls':
                      return <section key={id} className="calls-notes" aria-label="History">{callsBox}{after('calls') === 'notes' && notesBox}</section>;
                    case 'notes':
                      if (order[order.indexOf('notes') - 1] === 'calls') return null;
                      return <section key={id} className="calls-notes" aria-label="Notes">{notesBox}</section>;
                  }
                });
              })()}
            </>
          )}
        </div>
      </section>

      {detail ? <SourcePage d={detail} /> : <section className="panel lead-page" aria-label="Lead page" />}
      {editing && detail && <EditLead d={detail} onClose={() => setEditing(false)} onSaved={async () => { setEditing(false); await refreshDetail(); }} />}
    </div>
  );
}

/** Dialing a number flagged on this lead: Enter or Y calls it anyway, N or Esc doesn't. */
function FlaggedAsk({ e164, why, onAnswer }: { e164: string; why: string; onAnswer: (ok: boolean) => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (k !== 'enter' && k !== 'y' && k !== 'n' && k !== 'escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onAnswer(k === 'enter' || k === 'y');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onAnswer]);
  return (
    <div className="modal-back">
      <div className="modal" role="alertdialog" aria-label="Flagged number" style={{ width: 'min(440px, 100%)', padding: 16 }}>
        <p>{fmtPhone(e164)} is flagged: <b>{why}</b>. Continue?</p>
        <div className="row">
          <button className="btn primary" onClick={() => onAnswer(true)}>Yes, call it <kbd>Enter</kbd> <kbd>Y</kbd></button>
          <button className="btn" onClick={() => onAnswer(false)}>No <kbd>N</kbd></button>
        </div>
      </div>
    </div>
  );
}

/** What your "when the call list runs out" rules will put on next, and when (Automation → Rules). */
function RefillNote({ refill }: { refill: ListRefill }) {
  const n = refill.next;
  if (!n) return <span className="muted">Your rules for when the list runs out have no more leads to add right now.</span>;
  const at = new Date(n.ready_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return (
    <span>
      Next: <b>{n.rule_name.replace(/^then\s+/i, '')}</b>, {n.leads} lead{n.leads === 1 ? '' : 's'}, the first ready at {at}. They'll come onto the list by themselves.
    </span>
  );
}
