import * as z from 'zod/v4';

// Calling from the computer (Settings → Calling, "Call from this computer"). The browser does the call with Twilio's
// calling library; the server signs its short-lived token and keeps a row per dial (phone_dial). Until your Twilio
// keys are saved, a fake phone stands in, so the whole flow works without Twilio. Shapes shared by both sides.

/** Who places the calls: Twilio, or the fake phone that pretends to (no keys saved yet, and in tests). */
export type PhoneProviderName = 'twilio' | 'fake';

/** Your Twilio credit left (`GET /api/phone/balance`, null until the keys are saved). */
export interface TwilioBalance { balance: number; currency: string }
/** Under this much credit the call bar shows it in red, so you top up before calls stop. */
export const LOW_BALANCE = 5;

/** What a caller hears before leaving a voicemail, until you change it. */
export const DEFAULT_GREETING = "Sorry I missed your call. Please leave your name and number after the beep, and I'll call you right back.";
const BinUrl = z.string().trim().regex(/^https:\/\/[^\s]{8,300}$/, 'paste the TwiML Bin URL (it starts with https://)').nullable().default(null);

/** Your Twilio setup that isn't secret. The Account SID and API key are in the secrets file. */
export const PhoneSettings = z.object({
  /**
   * The TwiML App your outgoing calls go through (AP…). Its Voice URL is one of the two outgoing TwiML Bins: the CRM
   * sets it to `outgoing_url` or `outgoing_3way_url`, whichever `three_way` picks.
   */
  twiml_app_sid: z.string().trim().regex(/^AP[0-9a-f]{32}$/i, 'a TwiML App SID starts with AP and has 32 letters and digits after it').nullable().default(null),
  /** The name the CRM signs in to Twilio with, which the "incoming" TwiML Bin rings. Letters, digits, - and _. */
  identity: z.string().trim().regex(/^[\w-]{1,60}$/, 'use letters, digits, - and _ only').default('crm'),
  /** The "incoming" TwiML Bin's URL: a number bought with New number sends its calls there, so callbacks ring here. */
  incoming_url: BinUrl,
  /** The "outgoing" Bin's URL: calls the lead straight from your caller ID. */
  outgoing_url: BinUrl,
  /** The "outgoing (3-way)" Bin's URL: puts you in a conference room the CRM calls the lead into. */
  outgoing_3way_url: BinUrl,
  /**
   * 3-way calls: each outgoing call is a private Twilio conference room you join, and the CRM calls the lead (and anyone
   * you add) into it. Turning it on or off points the TwiML App at the matching outgoing Bin (`Phone.saveSettings`).
   */
  three_way: z.boolean().default(false),
  /** What a caller hears when you don't answer, before the beep. Read out by Twilio, so it goes in the "incoming" Bin. */
  voicemail_greeting: z.string().trim().min(5, 'type a greeting').max(400).default(DEFAULT_GREETING),
  /** Your own recorded greeting, kept on your Twilio account (Assets): played instead of reading `voicemail_greeting`. */
  greeting_url: z.string().url().startsWith('https://').nullable().default(null),
  /**
   * Record calls on this computer (both sides, from when the lead answers) and write them out with the AI here. Off
   * until you tick the consent box (`RECORDING_CONSENT`); nothing is recorded on Twilio.
   */
  record_calls: z.boolean().default(false),
});
export type PhoneSettings = z.infer<typeof PhoneSettings>;
export const DEFAULT_PHONE: PhoneSettings = {
  twiml_app_sid: null, identity: 'crm', incoming_url: null, outgoing_url: null, outgoing_3way_url: null, three_way: false,
  voicemail_greeting: DEFAULT_GREETING, greeting_url: null, record_calls: false,
};

/** The box you tick to record calls (Settings → Calling). */
export const RECORDING_CONSENT = 'By checking this you are acknowledging that you will disclose to prospects that these calls are being recorded';

/** The outgoing Bin URL the TwiML App should have: the 3-way one with 3-way calls on, else the normal one. */
export const outgoingUrlFor = (s: PhoneSettings): string | null => (s.three_way ? s.outgoing_3way_url : s.outgoing_url);

/** How long a callback rings the CRM before Twilio gives up: the "incoming" TwiML Bin's timeout, and the call bar's countdown. */
export const INCOMING_RING_SECONDS = 25;

/** A number New number replaced keeps ringing the CRM this many days (callbacks), then goes back to Twilio. */
export const RELEASE_AFTER_DAYS = 14;

/** A call in a 3-way room, as Twilio says it stands (its call status). */
export type LegStatus = 'queued' | 'initiated' | 'ringing' | 'in-progress' | 'completed' | 'busy' | 'no-answer' | 'failed' | 'canceled';
/** Twilio is done with the call. */
export const legDone = (s: LegStatus) => ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(s);

/** A 3-way room: the lead's call, and the people you added. */
export interface RoomStatus {
  lead: { sid: string; status: LegStatus; hold: boolean } | null;
  others: { sid: string; to: string; status: LegStatus; hold: boolean }[];
}

/** A number Twilio has free, for New number. */
export interface AvailableNumber {
  e164: string;
  /** The number's town: Twilio's locality, or its rate center made readable when Twilio leaves the locality out. */
  town: string | null;
  /** Where `town` came from: the rate center is the town the number is billed from, so it's close but not exact. */
  town_from: 'locality' | 'rate_center' | null;
  region: string | null;
  /** About how far from the town you searched near, when you searched near one. */
  miles?: number | null;
}

/** The short forms used in rate center names (LERG keeps them to 10 capital letters). */
const RATE_CENTER_WORDS: Record<string, string> = {
  FT: 'Fort', MT: 'Mount', MTN: 'Mountain', PT: 'Point', ST: 'St', STA: 'Station', SPG: 'Spring', SPGS: 'Springs',
  HTS: 'Heights', CY: 'City', JCT: 'Junction', LK: 'Lake', VLY: 'Valley', CTR: 'Center', BCH: 'Beach', PK: 'Park',
  HBR: 'Harbor', GRV: 'Grove', N: 'North', S: 'South', E: 'East', W: 'West', NO: 'North', SO: 'South',
};

/** A rate center as Twilio sends it ("FT WAYNE", "MISHAWAKA") as a town name ("Fort Wayne", "Mishawaka"). */
export function townFromRateCenter(rateCenter: string | null | undefined): string | null {
  const words = (rateCenter ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  return words
    .map((w) => {
      const up = w.toUpperCase();
      if (RATE_CENTER_WORDS[up]) return RATE_CENTER_WORDS[up];
      const word = up.charAt(0) + up.slice(1).toLowerCase();
      return /^Mc[a-z]/.test(word) ? `Mc${word.charAt(2).toUpperCase()}${word.slice(3)}` : word;
    })
    .join(' ');
}

/** The secrets your Twilio setup needs (the Account SID too, to keep it in one place). */
export const TWILIO_SECRETS = ['twilio_account_sid', 'twilio_api_key_sid', 'twilio_api_key_secret'] as const;
export type TwilioSecret = (typeof TWILIO_SECRETS)[number];

export const TwilioKeys = z.object({
  account_sid: z.string().trim().regex(/^AC[0-9a-f]{32}$/i, 'an Account SID starts with AC and has 32 letters and digits after it'),
  api_key_sid: z.string().trim().regex(/^SK[0-9a-f]{32}$/i, 'an API key SID starts with SK and has 32 letters and digits after it'),
  api_key_secret: z.string().trim().min(16, "that doesn't look like an API key secret").max(200),
});

/** What Settings shows about calling from the computer. Never the secrets themselves. */
export interface PhoneStatus {
  provider: PhoneProviderName;
  settings: PhoneSettings;
  /** Which Twilio keys are saved. */
  saved: Record<TwilioSecret, boolean>;
  /** What's still missing before calls go through Twilio, in words. Empty when ready. */
  missing: string[];
  /** The TwiML for the three TwiML Bins you make in Twilio, ready to paste. */
  twiml: TwimlBins;
}

/** The sign-in for the browser's phone. A Twilio token lasts an hour; the fake phone needs none. */
export type PhoneToken =
  | { provider: 'twilio'; token: string; identity: string; expires_at: string; three_way: boolean }
  | { provider: 'fake'; identity: string; three_way: boolean };

/** How a dial stands, as the browser tells it and Twilio's record confirms it. */
export const DIAL_STATES = ['requested', 'ringing', 'answered', 'ended', 'failed'] as const;
export type DialState = (typeof DIAL_STATES)[number];

/** A dial placed: what the browser passes to Twilio. */
export interface DialStarted {
  dial_id: string;
  provider: PhoneProviderName;
  to_e164: string;
  from_e164: string | null;
  /** The same key sent twice gives back the dial already made. */
  duplicate: boolean;
  /** 3-way calls are on: the call is a room the lead is called into (PhoneSettings.three_way). */
  three_way?: boolean;
  /** Record this call on this computer once the lead answers (PhoneSettings.record_calls). */
  record?: boolean;
}

/** A call recorded on this computer: one per dial, joined to its call when you save the outcome. */
export interface CallRecording {
  dial_id: string;
  seconds: number | null;
  /** Written out by the AI on this computer, "You:" and "Lead:" lines; null until it's done. */
  transcript: string | null;
}

export interface TwimlBins {
  outgoing: string;
  /** With 3-way calls on, the TwiML App uses this one in place of `outgoing`. */
  outgoing_3way: string;
  /** Rings the CRM, then takes a voicemail. */
  incoming: string;
}

/** Voicemails longer than this are cut off. */
export const VOICEMAIL_MAX_SECONDS = 120;

const xml = (t: string) => t.replace(/[{}]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The TwiML Bins to paste in Twilio. The outgoing one dials the lead from your caller ID, waiting to connect your
 * headset until they answer (answerOnBridge), so ring time is ring time. With 3-way calls on, the outgoing one instead
 * puts you in a private conference room named for the dial (quiet while you wait, gone when you leave), and the CRM
 * calls the lead into it. The incoming one rings the CRM; when nobody answers (or the CRM is closed, or you decline)
 * it reads your greeting and records a voicemail. When the recording ends, Twilio fetches HANGUP_TWIML (the Record's
 * action), which hangs up; without an action it would ask this Bin again and ring you once more. When you answer, the CRM ends the caller's side as you hang up, so they
 * never reach the greeting (`Phone.endIncoming`).
 */
/** Twilio's echo twimlet answering <Hangup/>: where the incoming Bin's Record goes when the voicemail is in. */
const HANGUP_TWIML = 'https://twimlets.com/echo?Twiml=%3CResponse%3E%3CHangup%2F%3E%3C%2FResponse%3E';

export function twimlBins(identity: string, greeting: string = DEFAULT_GREETING, greetingUrl: string | null = null): TwimlBins {
  return {
    outgoing_3way:
      '<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Dial>\n    <Conference beep="false" waitUrl="" startConferenceOnEnter="true" endConferenceOnExit="true">{{DialId}}</Conference>\n  </Dial>\n</Response>',
    outgoing:
      '<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Dial callerId="{{CallerId}}" answerOnBridge="true" timeout="30">\n    <Number>{{To}}</Number>\n  </Dial>\n</Response>',
    incoming:
      `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n` +
      // Answered straight away (no answerOnBridge), so the caller's sound is connected while Twilio rings you: answered
      // only once the ringing ends, their phone took seconds to connect and they missed the start of the greeting.
      `  <Dial timeout="${INCOMING_RING_SECONDS}">\n    <Client>${identity}</Client>\n  </Dial>\n` +
      `  <Pause length="1"/>\n` +
      (greetingUrl ? `  <Play>${xml(greetingUrl)}</Play>\n` : `  <Say voice="Polly.Matthew">${xml(greeting)}</Say>\n`) +
      `  <Record maxLength="${VOICEMAIL_MAX_SECONDS}" timeout="5" playBeep="true" trim="trim-silence" action="${HANGUP_TWIML}" method="GET"/>\n</Response>`,
  };
}

/** How a call to one of your numbers went. */
export type CallInResult = 'answered' | 'missed' | 'voicemail';
export const CALL_IN_LABEL: Record<CallInResult, string> = { answered: 'Answered', missed: 'Missed call', voicemail: 'Missed call · voicemail' };

/** A call to one of your numbers, as Twilio recorded it, with the lead that has the caller's number. */
export interface CallIn {
  id: string;
  from_e164: string;
  /** Your number they called. */
  to_e164: string | null;
  to_label: string | null;
  started_at: string;
  result: CallInResult;
  talk_seconds: number | null;
  voicemail_seconds: number | null;
  /** The voicemail written out, once it is. */
  transcript: string | null;
  /** When you opened or dismissed its alert. */
  seen_at: string | null;
  /** 1 when the number is blocked now: never an alert. */
  blocked: 0 | 1;
  lead_id: string | null;
  lead_name: string | null;
}

/** One of Twilio's errors from its Debugger: its code (like 13214), when, and what it says. */
export interface TwilioAlert {
  code: string;
  at: string;
  message: string;
  more_info: string | null;
  /** The call it's about (CA…), when it's about one. */
  call_sid?: string | null;
}

/** What Settings → Calling → Check they work found. */
export interface PhoneCheck {
  account: string;
  app: string | null;
  /** Where the TwiML App sends calls (the "outgoing" Bin's URL). */
  app_url: string | null;
  /** Which saved Bin that is, when it's one of them. */
  app_bin: 'outgoing' | 'outgoing_3way' | 'incoming' | null;
  errors: TwilioAlert[];
}

/** A number you blocked: when it calls, the CRM hangs up on it before it rings (and before voicemail). */
export interface BlockedNumber {
  e164: string;
  at: string;
  note: string | null;
}

/** The code ARMOR sends (its text) or reads out (a voicemail transcript): spoken digits may be words or split by spaces and commas. */
export function codeFrom(text: string): string | null {
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
  const t = text.toLowerCase().replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g, (w) => String(w === 'oh' ? 0 : words.indexOf(w)));
  for (const run of t.match(/\d(?:[\s,.-]*\d)*/g) ?? []) {
    const d = run.replace(/\D/g, '');
    if (d.length >= 4 && d.length <= 8) return d;
    // Read out twice in one breath: "1 2 3 4 5, 1 2 3 4 5".
    if (d.length % 2 === 0 && d.slice(0, d.length / 2) === d.slice(d.length / 2) && d.length / 2 >= 4) return d.slice(0, d.length / 2);
  }
  return null;
}
