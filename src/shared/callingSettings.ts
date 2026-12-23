import { SavedSheet, SheetLayout } from './sheetLayout.js';
import * as z from 'zod/v4';
import { BestTimeRules, STARTER_BEST_TIME } from './bestTime.js';
import { isStep } from './followUps.js';
import { STARTER_ORDER, SortStep } from './listOrder.js';
import { STARTER_TEXTS, TextTemplates } from './texts.js';

// Calling screen settings, shared by the server (which validates and stores them) and the UI (which edits them).
// You set every limit yourself; nothing here caps how much you call.

/** Actions that have keyboard shortcuts. Outcome keys are set per outcome. */
export const SHORTCUT_ACTIONS = {
  dial: { label: 'Dial / copy the number; on a call from the computer, hang up', keys: ['c'] },
  dials_up: { label: 'Calling from the computer: the lead\'s next number. Copying: one more dial', keys: ['d', 'ArrowRight', '>', '.'] },
  dials_down: { label: 'Calling from the computer: the lead\'s previous number. Copying: one less dial', keys: ['a', 'ArrowLeft', '<', ','] },
  list_down: { label: 'Move down the list', keys: ['ArrowDown', 's'] },
  list_up: { label: 'Move up the list', keys: ['ArrowUp', 'w'] },
  next: { label: 'Next lead you haven\'t worked yet', keys: ['n'] },
  skip: { label: 'Skip this lead', keys: ['q'] },
  undo: { label: 'Undo the last saved call (10 seconds)', keys: ['z'] },
  note: { label: 'Write a note', keys: ['t'] },
  search: { label: 'Search', keys: ['/'] },
  edit: { label: 'Edit the lead', keys: ['e'] },
  lookup: { label: 'Look up an incoming caller by number', keys: ['l'] },
  called_back: { label: 'Mark (or unmark) that this lead called you back (copying only)', keys: ['k'] },
  block: { label: 'Block the lead\'s numbers from calling you (asks first)', keys: ['b'] },
  copy_tag: { label: 'Copy "#MP Lead ID Last name" for your calendar', keys: ['i'] },
  do_not_call: { label: 'Tick (or untick) "Do not call" for this call', keys: ['x'] },
  voicemail: { label: 'Tick (or untick) "Left voicemail" for this call', keys: ['v'] },
  onspot: { label: 'Onspot!: set the appointment for right now, then log how it went', keys: ['o'] },
  switch_mode: { label: 'Show every button, not only the ones for this lead (calling from the computer: in the outcome popup)', keys: ['m'] },
  hangup: { label: 'Hang up (calling from the computer)', keys: ['h'] },
  mute: { label: 'Mute or unmute your microphone (calling from the computer)', keys: ['u'] },
} as const;
export type ShortcutAction = keyof typeof SHORTCUT_ACTIONS;

const key = z.string().min(1).max(20);

/**
 * Which leads can go on the call list and be dialed, as you start: everyone but booked leads. A lead in the dead pile
 * or with no good number never can, whatever this says.
 */
export const STARTER_CALLABLE = 'status != "appointment_set"';
const plan = z.array(z.string().refine(isStep, 'not a follow-up step')).max(10).default([]);

/** Bronze, silver, gold, platinum minimums, each higher than the one before. */
const Tier = z
  .array(z.number().int().min(0).max(100000).nullable())
  .length(4)
  .refine((t) => t.every((n, i) => n == null || t.slice(0, i).every((m) => m == null || m < n)), 'each tier needs a higher number than the one before')
  .default([null, null, null, null]);

export const CallingSettings = z.object({
  /** A condition (Python syntax) for the leads that can be called; blank means every lead with a good number, not dead. */
  callable_when: z.string().trim().max(2000).default(STARTER_CALLABLE),
  /** The lead sheet on the Calling screen: its blocks in order, shown or hidden (see sheetLayout.ts). */
  sheet: SheetLayout.default({ blocks: [], facts: [], calls_shown: 0, notes_rows: 2, dial_counter: true, caller_id: true }),
  /** Lead sheets you saved by name, to switch between. */
  sheet_layouts: z.array(SavedSheet).max(20).refine((ls) => new Set(ls.map((l) => l.name.toLowerCase())).size === ls.length, 'two saved lead sheets have the same name').default([]),
  /** "Your order" on the call list: sort steps, first to last (see listOrder.ts). */
  list_order: z.array(SortStep).max(10).default(STARTER_ORDER),
  /** "Best time first": the calling hours and how many calls an hour needs before your own rate counts (see bestTime.ts). */
  best_time: BestTimeRules.default(STARTER_BEST_TIME),
  /** Minutes before an unanswered lead comes back. 0 means right away. */
  retry_gap_minutes: z.number().int().min(0).max(60 * 24 * 60).default(240),
  /** When to try again after a no-show, sat-no-sale or prezi (see followUps.ts). An empty plan means due right away. */
  follow_ups: z
    .object({
      no_show: plan,
      sat_no_sale: plan,
      prezi: plan,
    })
    .default({ no_show: [], sat_no_sale: [], prezi: [] }),
  /** From this hour on, a new appointment or callback defaults to tomorrow morning instead of today. */
  late_cutoff_hour: z.number().int().min(0).max(24).default(21),
  /**
   * How "dial" works: copy the number, or call from this computer with your headset (Twilio; shared/phone.ts). QR code
   * and KDE Connect dialing were removed: a saved one reads as copy.
   */
  dial_method: z.preprocess((v) => (v === 'qr' || v === 'kdeconnect' ? 'copy' : v), z.enum(['copy', 'computer']).default('copy')),
  kdeconnect_device: z.string().max(100).nullable().default(null),
  /** Calling from the computer: a silent 5 to 6 second wait after every call before the next goes out (web/phone.ts). */
  call_cooldown: z.boolean().default(true),
  /** Fill talk minutes from the timer when you save. */
  use_timer: z.boolean().default(true),
  /** Outcomes can save as soon as you press the key, without Enter. Off means every outcome waits for Enter. */
  instant_save: z.boolean().default(true),
  /** A lead an appointment put back (no-show, sat no sale, prezi) goes to the top of the call list when you add it, not the bottom. */
  missed_appts_first: z.boolean().default(true),
  /** Which outcomes save without Enter (outcome code -> on/off). Outcomes not listed keep their default: those with nothing more to fill in. */
  instant_outcomes: z.record(z.string(), z.boolean()).default({}),
  shortcuts: z
    .object({
      actions: z.record(z.string(), z.array(key).max(5)).default({}),
      /** outcome code -> key */
      outcomes: z.record(z.string(), key.nullable()).default({}),
    })
    .default({ actions: {}, outcomes: {} }),
  scripts: z
    .object({
      agent_name: z.string().max(100).default(''),
      opener: z.string().max(5000).default(''),
      voicemail: z.string().max(5000).default(''),
    })
    .default({ agent_name: '', opener: '', voicemail: '' }),
  /** Your texts, with [[field]] filled in from the lead (see texts.ts). The first nine get keys 1-9 on the Calling screen. */
  texts: TextTemplates.default(STARTER_TEXTS),
  /** You record your calls: leads in all-party consent states get a reminder, and the script starts with the disclosure. */
  recording: z
    .object({
      on: z.boolean().default(false),
      disclosure: z.string().max(1000).default('Just so you know, this call is recorded.'),
    })
    .default({ on: false, disclosure: 'Just so you know, this call is recorded.' }),
  goals: z
    .object({
      dials: z.number().int().min(0).max(100000).nullable().default(null),
      contacts: z.number().int().min(0).max(100000).nullable().default(null),
      appointments: z.number().int().min(0).max(10000).nullable().default(null),
      presentations: z.number().int().min(0).max(10000).nullable().default(null),
    })
    .default({ dials: null, contacts: null, appointments: null, presentations: null }),
  /**
   * Streak tiers: bronze, silver, gold and platinum minimums for pickups, appts set and presentations. A day you hit
   * the dial goal gets the lowest tier all three reach (see streak.ts). null: no minimum set.
   */
  tiers: z
    .object({ pickups: Tier, appts: Tier, prezis: Tier })
    .default({ pickups: [null, null, null, null], appts: [null, null, null, null], prezis: [null, null, null, null] }),
  /** Days you don't work, so they don't break your goal streak: weekdays (0 Sunday to 6 Saturday) and dates (YYYY-MM-DD). */
  days_off: z
    .object({
      weekdays: z.array(z.number().int().min(0).max(6)).max(7).default([0, 6]),
      dates: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(2000).default([]),
    })
    .default({ weekdays: [0, 6], dates: [] }),
  alerts: z
    .object({
      desktop: z.boolean().default(true),
      sound: z.boolean().default(true),
      minutes_before: z.number().int().min(0).max(120).default(0),
      /** Minutes before an appointment with a time to alert; null turns appointment alerts off. */
      appt_minutes_before: z.number().int().min(0).max(240).nullable().default(15),
    })
    .default({ desktop: true, sound: true, minutes_before: 0, appt_minutes_before: 15 }),
});
export type CallingSettings = z.infer<typeof CallingSettings>;
