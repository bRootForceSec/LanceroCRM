import { createHmac } from 'node:crypto';
import { DomainError } from '../core/errors.js';
import type { Fetch } from './googleCalendar.js';
import { milesBetween } from './towns.js';
import { outgoingUrlFor, townFromRateCenter, type AvailableNumber, type LegStatus, type PhoneCheck, type PhoneSettings, type TwilioAlert, type TwilioBalance } from '../../shared/phone.js';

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
  // Issued a minute back and with no "not before": a computer clock a little ahead of Twilio's would otherwise have its
  // token turned down as not valid yet, until the clock catches up.
  const iat = Math.floor(now / 1000) - 60;
  const exp = Math.floor(now / 1000) + TOKEN_SECONDS;
  const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
  const payload = {
    jti: `${c.api_key_sid}-${iat}`,
    iss: c.api_key_sid,
    sub: c.account_sid,
    iat,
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

export interface TwilioCall {
  sid: string;
  status: string;
  from?: string;
  to?: string;
  parent_call_sid?: string | null;
  /** outbound-api: a call the CRM asked Twilio to make (the lead's call into a 3-way room). */
  direction?: string;
  start_time: string | null;
  end_time: string | null;
  duration: string | null;
}

/** A text Twilio has for one of your numbers. */
export interface TwilioMessage { direction: string; from: string; to: string; body: string | null; date_sent: string | null; date_created: string }

/** A recording Twilio made (a voicemail, from the "incoming" Bin's Record). */
export interface TwilioRecording {
  sid: string;
  call_sid: string;
  status: string;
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
  constructor(
    private creds: TwilioCreds,
    private fetcher: Fetch = fetch as unknown as Fetch,
    /** Sends a file (multipart form), for the voicemail greeting. */
    private uploader: (url: string, init: { method: 'POST'; headers: Record<string, string>; body: FormData }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> = fetch,
  ) {}

  private async send<T>(method: 'GET' | 'POST' | 'DELETE', url: string, form?: Record<string, string>): Promise<T> {
    const auth = Buffer.from(`${this.creds.api_key_sid}:${this.creds.api_key_secret}`).toString('base64');
    const headers: Record<string, string> = { authorization: `Basic ${auth}`, accept: 'application/json' };
    if (form) headers['content-type'] = 'application/x-www-form-urlencoded';
    const r = await this.fetcher(url, { method, headers, ...(form ? { body: new URLSearchParams(form).toString() } : {}) });
    if (r.status === 404) throw new DomainError('Twilio has no such record', 404);
    if (!r.ok) {
      // Twilio says what's wrong in `message` and `code` (a number already taken, an account that can't buy yet).
      let msg = '';
      let code: number | null = null;
      try {
        const b = (await r.json()) as { message?: string; code?: number };
        msg = b.message ?? '';
        code = typeof b.code === 'number' ? b.code : null;
      } catch {
        // No JSON body: the status says enough.
      }
      const said = msg ? ` (Twilio said: ${msg}${code ? `, error ${code}` : ''})` : '';
      if (r.status === 401) {
        throw new DomainError(
          `Twilio didn't accept these keys${said}. The secret must be the API key's own secret, shown once when you made the key, not your account's Auth Token. ` +
            'The key must also be made on the same account as the Account SID (not a subaccount), in the United States (US1) region.',
          502,
        );
      }
      if (r.status === 403) {
        throw new DomainError(`Twilio said this API key isn't allowed to do that${said}. Make a Standard API key (a Restricted one can't), and save it in Settings → Calling.`, 502);
      }
      throw new DomainError(msg ? `Twilio: ${msg}` : `Twilio answered ${r.status}`, 502);
    }
    return (r.status === 204 ? null : await r.json()) as T;
  }

  private get<T>(path: string): Promise<T> {
    return this.send<T>('GET', `${API}/Accounts/${this.creds.account_sid}${path}`);
  }

  /**
   * The numbers Twilio lets you call from: the ones on your account, and the caller IDs you verified with Twilio.
   */
  async callerIds(): Promise<Set<string>> {
    const [own, verified] = await Promise.all([
      this.ownNumbers(),
      this.get<{ outgoing_caller_ids?: { phone_number: string }[] }>('/OutgoingCallerIds.json?PageSize=1000'),
    ]);
    return new Set([...own, ...(verified.outgoing_caller_ids ?? []).map((n) => n.phone_number)]);
  }

  /** The numbers on your Twilio account (not ones you only verified, like your cell). */
  /** Texts to one of your numbers, newest first. */
  async messagesTo(to: string): Promise<TwilioMessage[]> {
    const r = await this.get<{ messages?: TwilioMessage[] }>(`/Messages.json?To=${encodeURIComponent(to)}&PageSize=20`);
    return r.messages ?? [];
  }

  async ownNumbers(): Promise<string[]> {
    const own = await this.get<{ incoming_phone_numbers?: { phone_number: string }[] }>('/IncomingPhoneNumbers.json?PageSize=1000');
    return (own.incoming_phone_numbers ?? []).map((n) => n.phone_number);
  }

  /** Local numbers Twilio has free in an area code, that can take calls, by town. */
  async availableNumbers(areaCode: string): Promise<AvailableNumber[]> {
    if (!/^[2-9]\d{2}$/.test(areaCode)) throw new DomainError('type a 3-digit area code');
    return this.findNumbers(`AreaCode=${areaCode}`);
  }

  /** Local numbers Twilio has free within `miles` of a point (its rate centers' locations), nearest first. */
  async availableNumbersNear(near: { lat: number; lng: number }, miles: number): Promise<AvailableNumber[]> {
    const found = await this.findNumbers(`NearLatLong=${near.lat.toFixed(4)},${near.lng.toFixed(4)}&Distance=${Math.round(miles)}`, 12);
    return found.sort((a, b) => (a.miles ?? Infinity) - (b.miles ?? Infinity) || a.e164.localeCompare(b.e164));
  }

  private async findNumbers(filter: string, size = 8): Promise<AvailableNumber[]> {
    const r = await this.get<{ available_phone_numbers?: { phone_number: string; locality?: string | null; region?: string | null; rate_center?: string | null; latitude?: string | null; longitude?: string | null }[] }>(
      `/AvailablePhoneNumbers/US/Local.json?${filter}&VoiceEnabled=true&PageSize=${size}`,
    );
    const at = /NearLatLong=([-\d.]+),([-\d.]+)/.exec(filter);
    const from = at ? { lat: Number(at[1]), lng: Number(at[2]) } : null;
    return (r.available_phone_numbers ?? [])
      .map((n): AvailableNumber => {
        // Twilio often leaves the locality out; the rate center is still the town the number belongs to.
        const locality = n.locality?.trim() || null;
        const fromRate = locality ? null : townFromRateCenter(n.rate_center);
        return {
          e164: n.phone_number,
          town: locality ?? fromRate,
          town_from: locality ? 'locality' : fromRate ? 'rate_center' : null,
          region: n.region ?? null,
          miles: from && n.latitude && n.longitude ? Math.round(milesBetween(from, { lat: Number(n.latitude), lng: Number(n.longitude) })) : null,
        };
      })
      .sort((a, b) => (a.town ?? '\uffff').localeCompare(b.town ?? '\uffff') || a.e164.localeCompare(b.e164));
  }

  /** Your account's credit left, as Twilio shows it on its console (`balance` is a string like "12.34"). */
  async balance(): Promise<TwilioBalance> {
    const r = await this.get<{ balance?: string; currency?: string }>('/Balance.json');
    const n = Number(r.balance);
    if (r.balance == null || Number.isNaN(n)) throw new DomainError("Twilio didn't say your balance", 502);
    return { balance: n, currency: r.currency || 'USD' };
  }

  /** What a US local number costs a month, in dollars, or null when Twilio doesn't say. */
  async localNumberPrice(): Promise<number | null> {
    const r = await this.send<{ phone_number_prices?: { number_type: string; current_price?: string }[] }>('GET', 'https://pricing.twilio.com/v1/PhoneNumbers/Countries/US');
    const p = r.phone_number_prices?.find((x) => x.number_type === 'local')?.current_price;
    return p != null && !Number.isNaN(Number(p)) ? Number(p) : null;
  }

  /** Buys a number. Calls to it go to `voiceUrl` (your "incoming" TwiML Bin), so they ring the CRM. */
  async buyNumber(e164: string, voiceUrl: string | null, name: string): Promise<{ sid: string; e164: string }> {
    const form: Record<string, string> = { PhoneNumber: e164, FriendlyName: name };
    if (voiceUrl) Object.assign(form, { VoiceUrl: voiceUrl, VoiceMethod: 'POST' });
    const r = await this.send<{ sid: string; phone_number: string }>('POST', `${API}/Accounts/${this.creds.account_sid}/IncomingPhoneNumbers.json`, form);
    return { sid: r.sid, e164: r.phone_number };
  }

  /** Gives a number back to Twilio, so it's no longer paid for. Gone already counts as done. */
  async releaseNumber(sid: string): Promise<void> {
    if (!/^PN[0-9a-f]{32}$/i.test(sid)) throw new DomainError('not a Twilio number id');
    try {
      await this.send('DELETE', `${API}/Accounts/${this.creds.account_sid}/IncomingPhoneNumbers/${sid}.json`);
    } catch (e) {
      if (!(e instanceof DomainError && e.status === 404)) throw e;
    }
  }

  /** Points the TwiML App's Request URL (Voice URL) at a TwiML Bin, so outgoing calls run that Bin. */
  async setAppUrl(appSid: string, url: string): Promise<void> {
    try {
      await this.send('POST', `${API}/Accounts/${this.creds.account_sid}/Applications/${appSid}.json`, { VoiceUrl: url, VoiceMethod: 'POST' });
    } catch (e) {
      if (e instanceof DomainError && e.status === 404) throw new DomainError('Twilio has no TwiML App with that SID on this account', 400);
      throw e;
    }
  }

  /**
   * Whether the keys work and the TwiML App is set up to dial: it has to send calls to the outgoing Bin that 3-way
   * calls pick (or, before its URL is saved here, at least not to nothing or the "incoming" Bin). Also brings Twilio's
   * latest errors (its Debugger), which say why a call was hung up when the browser only gets "31005".
   */
  async check(s: PhoneSettings): Promise<PhoneCheck> {
    // A Standard API key can't read the account itself (/Accounts/AC….json is for the Auth Token only), so the check
    // reads one recent call, which every Standard key may do, the same as placing and reading calls.
    await this.get<{ calls?: unknown[] }>('/Calls.json?PageSize=1');
    let app: string | null = null;
    let appUrl: string | null = null;
    let appBin: PhoneCheck['app_bin'] = null;
    if (s.twiml_app_sid) {
      let a: { friendly_name?: string; voice_url?: string | null };
      try {
        a = await this.get<{ friendly_name?: string; voice_url?: string | null }>(`/Applications/${s.twiml_app_sid}.json`);
      } catch (e) {
        if (e instanceof DomainError && e.status === 404) throw new DomainError('Twilio has no TwiML App with that SID on this account', 400);
        throw e;
      }
      app = a.friendly_name ?? s.twiml_app_sid;
      appUrl = a.voice_url?.trim() || null;
      appBin = !appUrl ? null : appUrl === s.outgoing_url ? 'outgoing' : appUrl === s.outgoing_3way_url ? 'outgoing_3way' : appUrl === s.incoming_url ? 'incoming' : null;
      const want = outgoingUrlFor(s);
      const bin = s.three_way ? 'Outgoing (3-way)' : 'Outgoing';
      const fix = want
        ? `Turn 3-way calls off and on again in Settings → Calling and the CRM points it at the "${bin}" Bin.`
        : `Paste the "${bin}" Bin's URL in Settings → Calling and the CRM points the TwiML App at it.`;
      if (!appUrl) throw new DomainError(`Your TwiML App "${app}" has no Request URL, so Twilio hangs up every call (31005). ${fix}`, 400);
      if (appBin === 'incoming') throw new DomainError(`Your TwiML App "${app}" sends calls to the "incoming" Bin, which rings this CRM instead of the lead. ${fix}`, 400);
      if (want && appUrl !== want) throw new DomainError(`Your TwiML App "${app}" doesn't send calls to the "${bin}" Bin, which ${s.three_way ? '3-way calls need' : 'calls without 3-way need'}. ${fix}`, 400);
    }
    return { account: `account ${this.creds.account_sid}`, app, app_url: appUrl, app_bin: appBin, errors: await this.alerts() };
  }

  /** Twilio's latest errors and warnings (Monitor → Errors), newest first, or none when they can't be read. */
  async alerts(): Promise<TwilioAlert[]> {
    try {
      const r = await this.send<{ alerts?: { error_code?: string; alert_text?: string; date_created?: string; more_info?: string; resource_sid?: string }[] }>(
        'GET', 'https://monitor.twilio.com/v1/Alerts?PageSize=5',
      );
      return (r.alerts ?? []).map((a) => {
        const text = a.alert_text ?? '';
        let msg = text;
        try {
          msg = new URLSearchParams(text).get('Msg') ?? text;
        } catch {
          // Not key=value text: show it as it is.
        }
        return { code: a.error_code ?? '', at: iso(a.date_created) ?? '', message: msg.slice(0, 300), more_info: a.more_info ?? null, call_sid: a.resource_sid ?? null };
      });
    } catch {
      return [];
    }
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
    // The lead's call into a 3-way room has no parent: it is its own leg to the lead.
    if (parent.direction === 'outbound-api') return readCallRecord(parent, [parent]);
    const kids = await this.get<{ calls: TwilioCall[] }>(`/Calls.json?ParentCallSid=${callSid}&PageSize=20`);
    return readCallRecord(parent, kids.calls ?? []);
  }

  // ---------- calls to your numbers, and their voicemails ----------

  /**
   * Calls people made to your numbers since the start of `sinceDay` (YYYY-MM-DD), newest first. The browser phone's own
   * calls come in to Twilio too (from client:…), so they're left out.
   */
  async callsIn(sinceDay: string): Promise<TwilioCall[]> {
    const r = await this.get<{ calls?: TwilioCall[] }>(`/Calls.json?StartTime%3E=${sinceDay}&PageSize=200`);
    return (r.calls ?? []).filter((c) => c.direction === 'inbound' && !!c.from && !c.from.startsWith('client:') && !c.parent_call_sid);
  }

  /** The legs a call made: the incoming Bin's ring to the CRM. */
  async childCalls(callSid: string): Promise<TwilioCall[]> {
    return (await this.get<{ calls?: TwilioCall[] }>(`/Calls.json?ParentCallSid=${callSid}&PageSize=20`)).calls ?? [];
  }

  /** What Twilio recorded on a call (a voicemail). */
  async recordings(callSid: string): Promise<TwilioRecording[]> {
    if (!/^CA[0-9a-f]{32}$/i.test(callSid)) throw new DomainError('not a Twilio call id');
    return (await this.get<{ recordings?: TwilioRecording[] }>(`/Recordings.json?CallSid=${callSid}&PageSize=20`)).recordings ?? [];
  }

  /** A recording's sound, as MP3. */
  async recordingAudio(recordingSid: string): Promise<Buffer> {
    if (!/^RE[0-9a-f]{32}$/i.test(recordingSid)) throw new DomainError('not a Twilio recording id');
    const auth = Buffer.from(`${this.creds.api_key_sid}:${this.creds.api_key_secret}`).toString('base64');
    const r = await this.fetcher(`${API}/Accounts/${this.creds.account_sid}/Recordings/${recordingSid}.mp3`, { headers: { authorization: `Basic ${auth}` } });
    if (r.status === 404) throw new DomainError('Twilio no longer has this voicemail', 404);
    if (!r.ok || !r.arrayBuffer) throw new DomainError(`Twilio answered ${r.status} for the voicemail`, 502);
    return Buffer.from(await r.arrayBuffer());
  }

  /** The call a leg belongs to: the caller's side of a call that rang the CRM. */
  async parentOf(callSid: string): Promise<string> {
    if (!/^CA[0-9a-f]{32}$/i.test(callSid)) throw new DomainError('not a Twilio call id');
    return (await this.get<TwilioCall>(`/Calls/${callSid}.json`)).parent_call_sid ?? callSid;
  }

  /**
   * Puts your recorded voicemail greeting on your Twilio account (Functions and Assets: a "lancero-crm" service with one
   * public asset) and returns its address, which stays the same when you record a new one. Twilio's steps: the service,
   * the asset, a new version of it with the file, a build, and deploying the build to the service's environment.
   */
  async uploadGreeting(wav: Uint8Array, pollMs = 1000): Promise<string> {
    const S = 'https://serverless.twilio.com/v1/Services';
    const services = await this.send<{ services: { sid: string; unique_name: string }[] }>('GET', `${S}?PageSize=50`);
    const svc = services.services.find((s) => s.unique_name === 'lancero-crm')
      ?? (await this.send<{ sid: string }>('POST', S, { UniqueName: 'lancero-crm', FriendlyName: 'LanceroCRM', IncludeCredentials: 'false' }));
    const assets = await this.send<{ assets: { sid: string; friendly_name: string }[] }>('GET', `${S}/${svc.sid}/Assets?PageSize=50`);
    const asset = assets.assets.find((a) => a.friendly_name === 'voicemail-greeting')
      ?? (await this.send<{ sid: string }>('POST', `${S}/${svc.sid}/Assets`, { FriendlyName: 'voicemail-greeting' }));
    const form = new FormData();
    form.append('Path', '/voicemail-greeting.wav');
    form.append('Visibility', 'public');
    form.append('Content', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'voicemail-greeting.wav');
    const auth = Buffer.from(`${this.creds.api_key_sid}:${this.creds.api_key_secret}`).toString('base64');
    const up = await this.uploader(`https://serverless-upload.twilio.com/v1/Services/${svc.sid}/Assets/${asset.sid}/Versions`, {
      method: 'POST', headers: { authorization: `Basic ${auth}` }, body: form,
    });
    if (!up.ok) throw new DomainError(`Twilio didn't take the recording (${up.status})`, 502);
    const version = (await up.json()) as { sid: string };
    const build = await this.send<{ sid: string }>('POST', `${S}/${svc.sid}/Builds`, { AssetVersions: version.sid });
    for (let i = 0; ; i++) {
      const st = await this.send<{ status: string }>('GET', `${S}/${svc.sid}/Builds/${build.sid}/Status`);
      if (st.status === 'completed') break;
      if (st.status === 'failed' || i > 60) throw new DomainError(`Twilio couldn't publish the recording (build ${st.status})`, 502);
      await new Promise((r) => setTimeout(r, pollMs));
    }
    const envs = await this.send<{ environments: { sid: string; unique_name: string; domain_name: string }[] }>('GET', `${S}/${svc.sid}/Environments`);
    const env = envs.environments.find((e) => e.unique_name === 'production')
      ?? (await this.send<{ sid: string; domain_name: string }>('POST', `${S}/${svc.sid}/Environments`, { UniqueName: 'production' }));
    await this.send('POST', `${S}/${svc.sid}/Environments/${env.sid}/Deployments`, { BuildSid: build.sid });
    return `https://${env.domain_name}/voicemail-greeting.wav`;
  }

  /** Which of your numbers a call that rang the CRM was made to: the "to" of the caller's side. */
  async calledNumber(callSid: string): Promise<string | null> {
    const parent = await this.parentOf(callSid);
    return (await this.get<TwilioCall>(`/Calls/${parent}.json`)).to ?? null;
  }

  // ---------- 3-way calls: a conference room per dial, named for the dial ----------

  /** Calls a number into the room (made if it isn't there yet), from your caller ID, letting you hear it ring. */
  async addParticipant(room: string, from: string, to: string, label: string): Promise<string> {
    const r = await this.send<{ call_sid: string }>('POST', `${API}/Accounts/${this.creds.account_sid}/Conferences/${encodeURIComponent(room)}/Participants.json`, {
      From: from, To: to, Label: label, EarlyMedia: 'true', Beep: 'false', StartConferenceOnEnter: 'true', EndConferenceOnExit: 'false', Timeout: '30',
    });
    return r.call_sid;
  }

  /** Where a call stands. */
  async callStatus(callSid: string): Promise<LegStatus> {
    return (await this.get<{ status: LegStatus }>(`/Calls/${callSid}.json`)).status;
  }

  /** Whether a call has dialed anyone itself: the browser's call did, so the TwiML App still has the 1-to-1 Bin. */
  async hasChildCalls(callSid: string): Promise<boolean> {
    return !!(await this.get<{ calls?: unknown[] }>(`/Calls.json?ParentCallSid=${callSid}&PageSize=1`)).calls?.length;
  }

  /** The room's id (CF…) while it's going, or null. */
  async roomSid(room: string): Promise<string | null> {
    const r = await this.get<{ conferences?: { sid: string }[] }>(`/Conferences.json?FriendlyName=${encodeURIComponent(room)}&Status=in-progress&PageSize=1`);
    return r.conferences?.[0]?.sid ?? null;
  }

  /** Puts someone in the room on hold (they hear music) or back. */
  async hold(roomSid: string, callSid: string, on: boolean): Promise<void> {
    await this.send('POST', `${API}/Accounts/${this.creds.account_sid}/Conferences/${roomSid}/Participants/${callSid}.json`, { Hold: on ? 'true' : 'false' });
  }

  /** Hangs up a call: one still ringing is cancelled, one that's on is ended. Already over counts as done. */
  async endCall(callSid: string, ringing: boolean): Promise<void> {
    try {
      await this.send('POST', `${API}/Accounts/${this.creds.account_sid}/Calls/${callSid}.json`, { Status: ringing ? 'canceled' : 'completed' });
    } catch (e) {
      if (!(e instanceof DomainError && (e.status === 404 || /not in-progress|not queued|cannot redirect/i.test(e.message)))) throw e;
    }
  }
}
