import { createHmac } from 'node:crypto';
import { DomainError } from '../core/errors.js';
import type { Fetch } from './googleCalendar.js';

// Twilio, for calling from the computer (domain/phone.ts). Two things only, both with Node's own crypto and fetch:
// the short-lived token the browser's calling library signs in with, and reading Twilio's record of a call after it
// ends (ring and talk time, how it ended). Signed with your API key (SK…), never your account's Auth Token.

const API = 'https://api.twilio.com/2010-04-01';
/** How long a browser token lasts. The browser asks for a new one before it runs out. */
export const TOKEN_SECONDS = 3600;

export interface TwilioCreds {
  account_sid: string;
  api_key_sid: string;
  api_key_secret: string;
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

/** A Twilio Access Token with a Voice grant: outgoing calls through your TwiML App, and incoming calls to `identity`. */
export function voiceToken(c: TwilioCreds, appSid: string, identity: string, now = Date.now()): { token: string; expires_at: string } {
  const iat = Math.floor(now / 1000);
  const exp = iat + TOKEN_SECONDS;
  const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
  const payload = {
    jti: `${c.api_key_sid}-${iat}`,
    iss: c.api_key_sid,
    sub: c.account_sid,
    iat,
    nbf: iat,
    exp,
    grants: { identity, voice: { incoming: { allow: true }, outgoing: { application_sid: appSid } } },
  };
  const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = createHmac('sha256', c.api_key_secret).update(body).digest('base64url');
  return { token: `${body}.${sig}`, expires_at: new Date(exp * 1000).toISOString() };
}

/** What Twilio says happened on a call, in our words. */
export interface CallRecord {
  /** Twilio has finished with the call: nothing in it will change. */
  final: boolean;
  /** The lead picked up (or their voicemail did). */
  answered: boolean;
  ring_seconds: number | null;
  talk_seconds: number | null;
  answered_at: string | null;
  ended_at: string | null;
  /** Twilio's status of the leg to the lead: completed, busy, no-answer, failed, canceled. */
  hangup_cause: string | null;
  /** Twilio's own fields, kept with the dial. */
  raw: unknown;
}

interface TwilioCall {
  sid: string;
  status: string;
  start_time: string | null;
  end_time: string | null;
  duration: string | null;
}

const FINAL = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);
const iso = (t: string | null | undefined) => (t && !Number.isNaN(Date.parse(t)) ? new Date(Date.parse(t)).toISOString() : null);
const secs = (a: string | null, b: string | null) => (a && b ? Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000)) : null);

/**
 * Works out the record from the browser's leg (parent) and the leg to the lead (child, made by the outgoing TwiML
 * Bin's Dial). Talk time is the child's duration; ring time is the rest of the child's time, or the whole parent
 * when nobody picked up.
 */
export function readCallRecord(parent: TwilioCall, children: TwilioCall[]): CallRecord {
  const child = [...children].sort((a, b) => (Date.parse(b.start_time ?? '') || 0) - (Date.parse(a.start_time ?? '') || 0))[0] ?? null;
  const leg = child ?? parent;
  const final = FINAL.has(parent.status) && (!child || FINAL.has(child.status));
  const talk = child && child.status === 'completed' && child.duration != null ? Number(child.duration) : null;
  const answered = !!talk || (child?.status === 'completed' && child.duration != null);
  const span = secs(leg.start_time, leg.end_time);
  const ring = answered ? (span != null && talk != null ? Math.max(0, span - talk) : null) : secs(parent.start_time, parent.end_time);
  const ended = iso(leg.end_time) ?? iso(parent.end_time);
  return {
    final,
    answered,
    ring_seconds: ring,
    talk_seconds: answered ? talk : 0,
    answered_at: answered && ended && talk != null ? new Date(Date.parse(ended) - talk * 1000).toISOString() : null,
    ended_at: ended,
    hangup_cause: leg.status,
    raw: { parent, children },
  };
}

/** Twilio's REST API, signed in with your API key. Tests pass a fake `fetch`. */
export class TwilioApi {
  constructor(private creds: TwilioCreds, private fetcher: Fetch = fetch as unknown as Fetch) {}

  private async get<T>(path: string): Promise<T> {
    const auth = Buffer.from(`${this.creds.api_key_sid}:${this.creds.api_key_secret}`).toString('base64');
    const r = await this.fetcher(`${API}/Accounts/${this.creds.account_sid}${path}`, { headers: { authorization: `Basic ${auth}`, accept: 'application/json' } });
    if (r.status === 401 || r.status === 403) throw new DomainError('Twilio refused your API key. Check the Account SID, API key SID and secret in Settings → Calling.', 502);
    if (r.status === 404) throw new DomainError('Twilio has no such record', 404);
    if (!r.ok) throw new DomainError(`Twilio answered ${r.status}`, 502);
    return (await r.json()) as T;
  }

  /** Checks the keys work and the TwiML App exists. Says what's wrong in words. */
  async check(appSid: string | null): Promise<{ account: string; app: string | null }> {
    const a = await this.get<{ friendly_name?: string; status?: string; type?: string }>('.json');
    if (a.status && a.status !== 'active') throw new DomainError(`your Twilio account is ${a.status}`, 502);
    let app: string | null = null;
    if (appSid) {
      try {
        app = (await this.get<{ friendly_name?: string }>(`/Applications/${appSid}.json`)).friendly_name ?? appSid;
      } catch (e) {
        if (e instanceof DomainError && e.status === 404) throw new DomainError('Twilio has no TwiML App with that SID on this account', 400);
        throw e;
      }
    }
    return { account: `${a.friendly_name ?? 'Twilio account'}${a.type === 'Trial' ? ' (trial: it can only call numbers you verified in Twilio)' : ''}`, app };
  }

  /** Twilio's record of a call the browser placed (its CallSid), or null when Twilio doesn't have it yet. */
  async callRecord(callSid: string): Promise<CallRecord | null> {
    if (!/^CA[0-9a-f]{32}$/i.test(callSid)) throw new DomainError('not a Twilio call id');
    let parent: TwilioCall;
    try {
      parent = await this.get<TwilioCall>(`/Calls/${callSid}.json`);
    } catch (e) {
      if (e instanceof DomainError && e.status === 404) return null;
      throw e;
    }
    const kids = await this.get<{ calls: TwilioCall[] }>(`/Calls.json?ParentCallSid=${callSid}&PageSize=20`);
    return readCallRecord(parent, kids.calls ?? []);
  }
}
