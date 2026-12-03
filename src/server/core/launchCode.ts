import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';

// Opening the CRM from its Start file without putting the access token in a link. The Start file writes a one-time
// code to the data folder and opens the browser on /?c=<code>; the server swaps it for the usual cookie and deletes
// it. Anyone who can read the data folder could read the token itself, so the file gives nothing away, and the link
// in the browser's history (or the process list) is dead once used or after a couple of minutes.

const FILE = 'launch-code';
/** How long a code works after it's written. */
export const LAUNCH_CODE_MS = 2 * 60_000;

/** Writes a new one-time code (replacing any unused one) and returns it. */
export function writeLaunchCode(dataDir: string): string {
  const code = randomBytes(24).toString('base64url');
  const f = path.join(dataDir, FILE);
  fs.writeFileSync(f, code, { mode: 0o600 });
  fs.chmodSync(f, 0o600);
  return code;
}

/** True, once, for the code just written; the code is then gone. A wrong code leaves the right one in place. */
export function takeLaunchCode(dataDir: string, given: string, now = Date.now()): boolean {
  const f = path.join(dataDir, FILE);
  let code: string;
  let at: number;
  try {
    code = fs.readFileSync(f, 'utf8').trim();
    at = fs.statSync(f).mtimeMs;
  } catch {
    return false;
  }
  if (now - at > LAUNCH_CODE_MS) {
    fs.rmSync(f, { force: true });
    return false;
  }
  const a = Buffer.from(given);
  const b = Buffer.from(code);
  if (!code || a.length !== b.length || !timingSafeEqual(a, b)) return false;
  fs.rmSync(f, { force: true });
  return true;
}
