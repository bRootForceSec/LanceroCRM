import type { DB } from '../db/connection.js';
import { DomainError } from '../core/errors.js';
import { getSetting, setSetting } from '../core/settings.js';
import { nowIso } from '../ids.js';
import { recordNumberCheck, updateNumber } from './numbers.js';
import type { TwilioMessage } from './twilio.js';
import { codeFrom } from '../../shared/phone.js';

// ARMOR's free spam check (armorhq.com, no account or key): test calls showing your number as caller ID go to AT&T,
// T-Mobile and Verizon phones, and each carrier's label comes back. It's a public MCP server (JSON-RPC over HTTP):
// start_number_check calls the number and reads a code, confirm_number_check takes the code and starts the test,
// number_check_results reads it. A finished check fills in the checklist's test calls and the number's reputation.

export const ARMOR_URL = 'https://api.armorhq.com/api/free-check/mcp';
const TIMEOUT_MS = 30_000;
/** ARMOR's terms: its results are kept no longer than this. */
const KEEP_MS = 14 * 86_400_000;
const SETTING = 'spam_checks';

type Fetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response>;

export type CarrierOutcome = 'flagged' | 'clear' | 'not_connected' | 'pending';
export interface CarrierResult { carrier: string; outcome: CarrierOutcome; label?: string | null; screenshot_url?: string | null }
/** What number_check_results gives back (its structuredContent, or the same JSON as text). */
export interface ArmorResults {
  verdict?: 'running' | 'flagged' | 'clear' | 'inconclusive';
  carriers?: CarrierResult[];
  results_url?: string;
  retry_after_seconds?: number;
  status_message?: string;
  message?: string;
  set_id?: string;
}

/** A talking-to-ARMOR client: one MCP session, opened on the first call. */
export class ArmorClient {
  private session: string | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  constructor(private fetcher: Fetch = fetch, private url = ARMOR_URL) {}

  private async send(method: string, params?: unknown, notify = false): Promise<unknown> {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (this.session) headers['mcp-session-id'] = this.session;
    const id = notify ? undefined : this.nextId++;
    let r: Response;
    try {
      r = await this.fetcher(this.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, ...(id ? { id } : {}), ...(params ? { params } : {}) }), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new DomainError(`Couldn't reach ARMOR: ${(e as Error).message}`, 502);
    }
    this.session = r.headers.get('mcp-session-id') ?? this.session;
    if (!r.ok) throw new DomainError(`ARMOR answered ${r.status}: ${(await r.text()).slice(0, 200)}`, 502);
    if (notify) return null;
    const msg = readReply(await r.text(), r.headers.get('content-type') ?? '', id!);
    if (msg.error) throw new DomainError(`ARMOR: ${msg.error.message}`, 502);
    return msg.result;
  }

  /** Calls one of ARMOR's tools and gives back its data. ARMOR's refusals (a wrong code...) are DomainErrors in its words. */
  async call(tool: string, args: Record<string, string>): Promise<ArmorResults> {
    this.ready ??= this.send('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'LanceroCRM', version: '1' } })
      .then(() => this.send('notifications/initialized', undefined, true))
      .then(() => undefined, (e) => { this.ready = null; throw e; });
    await this.ready;
    const res = (await this.send('tools/call', { name: tool, arguments: args })) as { content?: { type: string; text?: string }[]; structuredContent?: ArmorResults; isError?: boolean };
    const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
    if (res.isError) throw new DomainError(text.replace(/^MCP error -?\d+: /, '') || 'ARMOR refused that', 400);
    if (res.structuredContent) return res.structuredContent;
    try {
      return JSON.parse(text) as ArmorResults;
    } catch {
      return { message: text };
    }
  }
}

type RpcMessage = { id?: number; result?: unknown; error?: { message: string } };
/** One JSON-RPC answer, sent as plain JSON or as server-sent events. */
export function readReply(body: string, contentType: string, id: number): RpcMessage {
  const msgs: RpcMessage[] = contentType.includes('text/event-stream')
    ? body.split(/\r?\n\r?\n/).map((ev) => ev.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')).filter(Boolean).map((d) => JSON.parse(d) as RpcMessage)
    : [JSON.parse(body) as RpcMessage].flat();
  const m = msgs.find((x) => x.id === id);
  if (!m) throw new DomainError('ARMOR sent no answer', 502);
  return m;
}

// ---------- the check, per caller ID number ----------

/** A number's latest check, kept by number id in the `spam_checks` setting. */
export interface SpamCheck {
  set_id: string;
  started_at: string;
  verdict: 'running' | 'flagged' | 'clear' | 'inconclusive';
  carriers: CarrierResult[];
  results_url: string | null;
  finished_at: string | null;
}

function loadChecks(db: DB, now = Date.now()): Record<string, SpamCheck> {
  const all = getSetting<Record<string, SpamCheck>>(db, SETTING) ?? {};
  return Object.fromEntries(Object.entries(all).filter(([, c]) => now - Date.parse(c.started_at) < KEEP_MS));
}
function saveCheck(db: DB, numberId: string, check: SpamCheck) {
  setSetting(db, SETTING, { ...loadChecks(db), [numberId]: check });
}

/** Every number's latest check from the last 14 days. */
export function spamChecks(db: DB) {
  return loadChecks(db);
}

function numberOf(db: DB, id: string) {
  const n = db.prepare('SELECT e164, status FROM caller_number WHERE id = ?').get(id) as { e164: string; status: string } | undefined;
  if (!n) throw new DomainError('number not found', 404);
  if (n.status === 'retired') throw new DomainError('that number is retired');
  return n.e164;
}

/** Step 1 by hand: ARMOR calls the number and reads out a code (the fallback when its text doesn't come). */
export async function startSpamCheck(db: DB, armor: ArmorClient, numberId: string) {
  const r = await armor.call('start_number_check', { phone_number: numberOf(db, numberId), method: 'call' });
  return { message: r.message ?? r.status_message ?? null, started_at: nowIso() };
}

/** Step 2: the code; ARMOR starts the test calls. */
export async function confirmSpamCheck(db: DB, armor: ArmorClient, numberId: string, code: string) {
  const r = await armor.call('confirm_number_check', { phone_number: numberOf(db, numberId), code });
  if (!r.set_id) throw new DomainError(r.message ?? "ARMOR didn't start the test");
  const check: SpamCheck = { set_id: r.set_id, started_at: nowIso(), verdict: 'running', carriers: [], results_url: r.results_url ?? null, finished_at: null };
  saveCheck(db, numberId, check);
  return check;
}

/** Step 3: reads the results once. A finished check is written to the checklist and the number's reputation. */
export async function spamCheckResults(db: DB, armor: ArmorClient, numberId: string) {
  const check = loadChecks(db)[numberId];
  if (!check) return { check: null, retry_after_seconds: null, status_message: null };
  if (check.verdict !== 'running') return { check, retry_after_seconds: null, status_message: null };
  const e164 = (db.prepare('SELECT e164 FROM caller_number WHERE id = ?').get(numberId) as { e164: string } | undefined)?.e164;
  if (!e164) throw new DomainError('number not found', 404);
  const r = await armor.call('number_check_results', { phone_number: e164, set_id: check.set_id });
  const next: SpamCheck = { ...check, carriers: r.carriers ?? check.carriers, results_url: r.results_url ?? check.results_url };
  if (r.verdict && r.verdict !== 'running') {
    next.verdict = r.verdict;
    next.finished_at = nowIso();
    const reputation = recordSpamCheck(db, numberId, next.carriers);
    saveCheck(db, numberId, next);
    return { check: next, reputation, retry_after_seconds: null, status_message: null };
  }
  saveCheck(db, numberId, next);
  return { check: next, retry_after_seconds: r.retry_after_seconds ?? 10, status_message: r.status_message ?? null };
}

const ITEM: Record<string, string> = { att: 'test_att', tmobile: 'test_tmobile', verizon: 'test_verizon' };
const WORDS: Record<CarrierOutcome, string> = { flagged: 'flagged as spam', clear: 'no spam label', not_connected: 'did not connect', pending: 'still testing' };

/**
 * Writes a finished check: each carrier's test call on the checklist, and the number's reputation. A carrier that didn't
 * connect isn't clear: with no flag but a gap, the number is left 'investigating'.
 */
export function recordSpamCheck(db: DB, numberId: string, carriers: CarrierResult[], today = new Date().toLocaleDateString('en-CA')) {
  const clear = new Set<string>();
  for (const c of carriers) {
    const item = ITEM[c.carrier.toLowerCase().replace(/[^a-z]/g, '')];
    if (item && c.outcome === 'clear') clear.add(item);
    if (!item || c.outcome === 'pending') continue;
    // The results link isn't kept here: ARMOR's terms keep its data 14 days (it's in the spam_checks setting until then).
    const note = `ARMOR test: ${WORDS[c.outcome]}${c.label && c.outcome === 'flagged' ? ` ("${c.label}")` : ''}`;
    recordNumberCheck(db, numberId, { item, checked_on: today, result: c.outcome === 'clear' ? 'ok' : 'problem', note });
  }
  const reputation = carriers.some((c) => c.outcome === 'flagged') ? 'flagged' : clear.size === Object.keys(ITEM).length ? 'clear' : 'investigating';
  updateNumber(db, numberId, { reputation_status: reputation });
  return reputation;
}

// ---------- the code by text, read for you ----------

/** Waiting for ARMOR's text to a number. Once the code is in, this ends and the number's check (above) is running. */
export interface TextWait { phase: 'waiting' | 'no_text' | 'failed'; started_at: string; message: string | null }
/** Texts to a number, newest first; null when Twilio isn't set up. */
type Waiting = TextWait & { timer?: ReturnType<typeof setTimeout> };
export type TextsTo = (e164: string) => Promise<TwilioMessage[] | null>;
/** Texts can be stamped a little before the check started by Twilio's clock. */
const SKEW_MS = 30_000;

/** The code in ARMOR's newest text to the number since `since`. Only texts in; the body never leaves this function. */
export function codeInTexts(messages: TwilioMessage[], to: string, since: number): string | null {
  for (const m of messages) {
    if (m.direction !== 'inbound' || m.to !== to) continue;
    if (Date.parse(m.date_sent ?? m.date_created) < since - SKEW_MS) continue;
    const code = m.body ? codeFrom(m.body) : null;
    if (code) return code;
  }
  return null;
}

/**
 * "Check for spam": ARMOR texts the number a code, this reads it from Twilio's Messages list every few seconds and
 * starts the test with it, so nobody types it. After `forMs` with no text it gives up and the dialog offers the call.
 * Stopped with the server (numberRoutes' onClose).
 */
export class SpamTextWatcher {
  private waits = new Map<string, Waiting>();
  private stopped = false;
  constructor(
    private db: DB,
    private armor: ArmorClient,
    private texts: TextsTo,
    private log: { info(o: object, m: string): void; warn(o: object, m: string): void },
    private everyMs = 3_000,
    private forMs = 120_000,
  ) {}

  async start(numberId: string): Promise<TextWait> {
    const e164 = numberOf(this.db, numberId);
    this.clear(numberId);
    // Before ARMOR sends anything: can we read the texts at all?
    if ((await this.texts(e164)) === null) throw new DomainError("Twilio isn't set up in Settings → Calling, so the CRM can't read ARMOR's text. Use \"Call me with the code\" instead.");
    await this.armor.call('start_number_check', { phone_number: e164, method: 'sms' });
    const started = Date.now();
    const wait: Waiting = { phase: 'waiting', started_at: new Date(started).toISOString(), message: null };
    this.waits.set(numberId, wait);
    this.log.info({ numberId }, 'ARMOR spam check: waiting for the code by text');
    const look = async () => {
      if (this.stopped || this.waits.get(numberId) !== wait) return;
      try {
        const code = codeInTexts((await this.texts(e164)) ?? [], e164, started);
        if (this.stopped || this.waits.get(numberId) !== wait) return;
        if (code) {
          await confirmSpamCheck(this.db, this.armor, numberId, code);
          this.waits.delete(numberId);
          this.log.info({ numberId }, 'ARMOR spam check: code read from the text, test started');
          return;
        }
        if (Date.now() - started >= this.forMs) {
          Object.assign(wait, { phase: 'no_text', message: "ARMOR's text didn't arrive in 2 minutes." });
          return;
        }
        wait.timer = setTimeout(look, this.everyMs);
      } catch (e) {
        this.log.warn({ numberId, err: (e as Error).message }, 'ARMOR spam check: reading the code failed');
        Object.assign(wait, { phase: 'failed', message: (e as Error).message });
      }
    };
    wait.timer = setTimeout(look, this.everyMs);
    return this.status(numberId)!;
  }

  status(numberId: string): TextWait | null {
    const w = this.waits.get(numberId);
    return w ? { phase: w.phase, started_at: w.started_at, message: w.message } : null;
  }

  /** Forgets a number's wait (you went on by call or typed the code). */
  clear(numberId: string) {
    clearTimeout(this.waits.get(numberId)?.timer);
    this.waits.delete(numberId);
  }

  stop() {
    this.stopped = true;
    for (const id of this.waits.keys()) this.clear(id);
  }
}
