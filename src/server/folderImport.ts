import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { defaultDataDir } from './config.js';
import { otherRunningCopy } from './server.js';

// Moving to the LanceroCRM folder from the desktop app or the Linux service: on the folder's first start, its Data
// folder takes a copy of their data (the database, your keys, the imported files). The old data folder is left as it
// was, with a note in it saying where the data went. It happens once, and only while the folder has no leads yet.

/** Written to the folder's Data when the data came over; its being there means it never happens again. */
export const IMPORTED_NOTE = 'imported-from.txt';
const NOTE_LEFT_BEHIND = 'MOVED TO LANCEROCRM.txt';

export type BringOver =
  | { kind: 'none' }
  | { kind: 'copied'; from: string; leads: number }
  /** The old copy is still running: copying now could miss what it writes next. */
  | { kind: 'old_running'; from: string };

function leadCount(file: string): number {
  const db = new Database(file, { fileMustExist: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM lead').get() as { n: number }).n;
  } catch {
    return 0; // not a CRM database (or an empty file)
  } finally {
    db.close();
  }
}

/**
 * Before the folder's server opens its database: copies an older install's data into `dataDir` if there is one and
 * the folder has no leads of its own. `oldDir` is where the desktop app and the Linux service keep their data.
 */
export async function bringOverOldData(dataDir: string, oldDir = defaultDataDir({ ...process.env, MPCRM_DATA_DIR: undefined })): Promise<BringOver> {
  const here = path.resolve(dataDir);
  const from = path.resolve(oldDir);
  const oldDb = path.join(from, 'crm.sqlite');
  const newDb = path.join(here, 'crm.sqlite');
  if (from === here || fs.existsSync(path.join(here, IMPORTED_NOTE)) || !fs.existsSync(oldDb)) return { kind: 'none' };
  // The folder already running (a second Start): its database is in use.
  if (otherRunningCopy(here)) return { kind: 'none' };
  if (fs.existsSync(newDb) && leadCount(newDb) > 0) return { kind: 'none' };
  const leads = leadCount(oldDb);
  if (leads === 0) return { kind: 'none' };
  if (otherRunningCopy(from)) return { kind: 'old_running', from };

  fs.mkdirSync(here, { recursive: true, mode: 0o700 });
  // The folder's own empty database (from a first start before this) is kept aside, never deleted.
  for (const ext of ['', '-wal', '-shm']) {
    if (fs.existsSync(newDb + ext)) fs.renameSync(newDb + ext, `${newDb}.empty-${Date.now()}${ext}`);
  }
  // SQLite's own backup: a consistent copy, with anything still in the old write-ahead log.
  const src = new Database(oldDb, { fileMustExist: true });
  try {
    await src.backup(newDb);
  } finally {
    src.close();
  }
  fs.chmodSync(newDb, 0o600);
  for (const f of ['secrets.json']) {
    if (fs.existsSync(path.join(from, f))) fs.copyFileSync(path.join(from, f), path.join(here, f));
  }
  if (fs.existsSync(path.join(from, 'imports'))) fs.cpSync(path.join(from, 'imports'), path.join(here, 'imports'), { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(here, IMPORTED_NOTE), `Copied from ${from} on ${at} (${leads} leads).\n`, { mode: 0o600 });
  try {
    fs.writeFileSync(
      path.join(from, NOTE_LEFT_BEHIND),
      `Your CRM data was copied to ${here} on ${at}, and LanceroCRM uses it from there now.\n` +
        `This folder was left as it was. Don't start the old app or service again: what you do in it won't show in LanceroCRM.\n`,
    );
  } catch {
    // Only a note; the copy is done.
  }
  return { kind: 'copied', from, leads };
}
