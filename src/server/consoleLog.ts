import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';

// The LanceroCRM folder's console window is its live log: one readable line for each thing that happens. The server
// logs with pino (JSON lines); this turns each line into words for the console and keeps the JSON in a log file
// (Data/logs/crm.log), which is what someone sends you when something goes wrong. The logger already leaves out query
// strings, bodies and cookies (app.ts), so neither shows names, numbers or the access token.

const LOG_FILE = 'crm.log';
/** A log file bigger than this is moved aside (crm.1.log) when the CRM starts. */
const ROTATE_BYTES = 5 * 1024 * 1024;
/** A request slower than this shows in yellow. */
const SLOW_MS = 500;

const COLORS = { dim: '\x1b[2m', red: '\x1b[31m', yellow: '\x1b[33m', green: '\x1b[32m', cyan: '\x1b[36m', reset: '\x1b[0m' };
type Color = keyof typeof COLORS;

interface LogLine {
  level?: number;
  reqId?: string | number;
  time?: number;
  msg?: string;
  req?: { method?: string; url?: string };
  res?: { statusCode?: number };
  responseTime?: number;
  err?: { message?: string } | string;
}

const two = (n: number) => String(n).padStart(2, '0');
const clock = (t: number) => {
  const d = new Date(t);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

/** What each request was, by its id: Fastify says it on "incoming request" and only the id on "request completed". */
type Requests = Map<string | number, { method?: string; url?: string }>;

/**
 * One JSON log line in words, or null for lines the console leaves out: "incoming request" (noted in `requests`, and
 * shown with its "request completed" line), and pages and files the browser loads, unless they failed.
 */
export function formatLogLine(raw: string, color = false, requests: Requests = new Map()): string | null {
  let l: LogLine;
  try {
    l = JSON.parse(raw) as LogLine;
  } catch {
    return raw.trim() || null;
  }
  const paint = (c: Color, s: string) => (color ? `${COLORS[c]}${s}${COLORS.reset}` : s);
  const when = paint('dim', clock(l.time ?? Date.now()));
  const level = l.level ?? 30;
  if (l.msg === 'incoming request') {
    if (l.reqId !== undefined && l.req) {
      requests.set(l.reqId, l.req);
      // A request that never completes (the server stopping) mustn't keep its entry for ever.
      if (requests.size > 500) requests.delete(requests.keys().next().value!);
    }
    return null;
  }
  if (l.msg === 'request completed') {
    const req = l.req ?? (l.reqId !== undefined ? requests.get(l.reqId) : undefined) ?? {};
    if (l.reqId !== undefined) requests.delete(l.reqId);
    const status = l.res?.statusCode ?? 0;
    const url = req.url ?? '';
    if (!url.startsWith('/api/') && status < 400) return null;
    const ms = Math.round(l.responseTime ?? 0);
    const c: Color = status >= 500 ? 'red' : status >= 400 || ms >= SLOW_MS ? 'yellow' : 'green';
    return `${when}  ${paint(c, String(status))}  ${(req.method ?? '').padEnd(6)} ${url}  ${paint(ms >= SLOW_MS ? 'yellow' : 'dim', `${ms} ms`)}`;
  }
  const err = typeof l.err === 'string' ? l.err : l.err?.message;
  const text = [l.msg, err].filter(Boolean).join(': ');
  if (level >= 50) return `${when}  ${paint('red', `ERROR  ${text}`)}`;
  if (level >= 40) return `${when}  ${paint('yellow', `WARN   ${text}`)}`;
  return `${when}  ${paint('cyan', text)}`;
}

/** Moves a big log file aside and opens the log for adding to. */
function openLogFile(logsDir: string): fs.WriteStream {
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const file = path.join(logsDir, LOG_FILE);
  try {
    if (fs.statSync(file).size > ROTATE_BYTES) fs.renameSync(file, path.join(logsDir, 'crm.1.log'));
  } catch {
    // No log file yet: nothing to move.
  }
  return fs.createWriteStream(file, { flags: 'a', mode: 0o600 });
}

/** Where the server's log goes in the folder: the JSON to Data/logs/crm.log, and words to the console. */
export function consoleLog(logsDir: string, out: NodeJS.WritableStream = process.stdout, color = !!(out as { isTTY?: boolean }).isTTY): Writable {
  const file = openLogFile(logsDir);
  const requests: Requests = new Map();
  let partial = '';
  return new Writable({
    write(chunk: Buffer | string, _enc, done) {
      const text = partial + chunk.toString();
      const lines = text.split('\n');
      partial = lines.pop() ?? '';
      for (const raw of lines) {
        if (!raw.trim()) continue;
        file.write(`${raw}\n`);
        const shown = formatLogLine(raw, color, requests);
        if (shown) out.write(`${shown}\n`);
      }
      done();
    },
    final(done) {
      file.end(done);
    },
  });
}
