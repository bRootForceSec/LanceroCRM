import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { loadConfig, ensureDirs, loadOrCreateToken, type Config } from './config.js';
import { openDatabase, type DB } from './db/connection.js';
import { buildApp } from './http/app.js';
import { rebuildLeadState } from './domain/leadState.js';
import { tagLeadsWithLastButton, tagLeadsWithUnitrustResult } from './domain/buttons.js';
import { routinesToRules } from './domain/rules.js';
import { Updates, readBuildInfo, type Runtime, type UpdateProvider } from './updates.js';
import { DraftWorker } from './domain/drafts.js';
import { BulkImporter } from './domain/bulkImport.js';
import { PageChecker } from './domain/pageTurnFix.js';
import { RuleRunner } from './domain/rules.js';
import { GoogleCalendar } from './domain/googleCalendar.js';
import { Phone } from './domain/phone.js';
import { makeReader } from './ai/readers.js';
import { loadAiSettings } from './ai/settings.js';
import { Secrets } from './ai/settings.js';
import { runBackupCheckIfDue, applySavedBackupFolder } from './backup.js';

// Starts the CRM: database, HTTP server, background jobs. Used by `npm start` (main.ts) and the desktop app.

const here = path.dirname(fileURLToPath(import.meta.url));

export interface StartOptions {
  env?: NodeJS.ProcessEnv;
  runtime?: Runtime;
  /** Use another free port when the configured one is taken (the desktop app does; a service should fail loudly). */
  portFallback?: boolean;
  logStream?: NodeJS.WritableStream;
  /** The desktop app's updater. */
  updater?: UpdateProvider;
  /** The desktop app: brings its window up on this lead, for lead links clicked in a browser. */
  openLead?: (leadId: string) => void;
  /** The folder: stops the CRM as closing its window does ("Stop the CRM" in Settings). */
  quit?: () => void;
}

export interface RunningServer {
  app: FastifyInstance;
  db: DB;
  config: Config;
  token: string;
  url: string;
  webBuilt: boolean;
  stop(): Promise<void>;
}

export class AlreadyRunningError extends Error {
  constructor(readonly pid: number, readonly dataDir: string) {
    super(`The CRM is already running from this data folder (process ${pid}).`);
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // EPERM means it exists but belongs to someone else.
    return e?.code === 'EPERM';
  }
}

/** The port the CRM running from this data folder listens on, if it wrote one. */
export function runningPort(dataDir: string): number | null {
  try {
    const port = Number(fs.readFileSync(path.join(dataDir, 'server.port'), 'utf8'));
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

/** The pid of another copy of the CRM using this data folder, if one is running. */
export function otherRunningCopy(dataDir: string): number | null {
  try {
    const pid = Number(fs.readFileSync(path.join(dataDir, 'server.pid'), 'utf8'));
    return pid && pid !== process.pid && alive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function portIsFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

function anyFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, host, () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const config = loadConfig(opts.env ?? process.env);
  ensureDirs(config);
  const other = otherRunningCopy(config.dataDir);
  if (other) throw new AlreadyRunningError(other, config.dataDir);
  if (opts.portFallback && !(await portIsFree(config.port, config.host))) config.port = await anyFreePort(config.host);

  const db = openDatabase(config.dbFile);
  // Backups go to the folder chosen in Settings → Backups, if one was.
  applySavedBackupFolder(db, config);
  // lead_state is derived; refreshing it on start keeps time-based statuses current.
  rebuildLeadState(db);
  // Once, after the update that made buttons tag leads: older leads get the tag of their last call's button.
  tagLeadsWithLastButton(db, new Date().toISOString());
  // Once, after the update that made Unitrust colors tags: leads whose last word is Unitrust's get that result's tag.
  tagLeadsWithUnitrustResult(db, new Date().toISOString());
  // Once, after the update that took routines away: their steps become "when the call list runs out" rules.
  routinesToRules(db);
  const token = loadOrCreateToken(config);
  const webDir = [path.resolve(here, '../web'), path.resolve(here, '../../dist/web')].find((d) => fs.existsSync(path.join(d, 'index.html'))) ?? null;
  const build = readBuildInfo(path.resolve(here, '../build-info.json'));
  const updates = new Updates(config.appDir, build, undefined, opts.runtime, opts.updater);
  const secrets = Secrets.inDataDir(config.dataDir);
  const drafts = new DraftWorker(db, secrets);
  const bulk = new BulkImporter(db, config.importsDir, drafts);
  const pageChecker = new PageChecker(db, config.importsDir, () => makeReader(loadAiSettings(db), secrets), (m) => app.log.warn(m));
  const calendar = new GoogleCalendar(db, secrets, config.publicOrigin ?? `http://127.0.0.1:${config.port}`, undefined, (m) => app.log.warn(m));
  const phone = new Phone(db, secrets, undefined, (m) => app.log.warn(m));
  const app = await buildApp({ db, config, token, webDir, logger: true, logStream: opts.logStream, updates, drafts, bulk, secrets, pageChecker, openLead: opts.openLead, calendar, phone, quit: opts.quit });

  const pidFile = path.join(config.dataDir, 'server.pid');
  fs.writeFileSync(pidFile, String(process.pid), { mode: 0o600 });

  await app.listen({ host: config.host, port: config.port });
  // Where it's listening, for a second Start of the folder to open the browser on (the port can differ when 5170 is taken).
  const portFile = path.join(config.dataDir, 'server.port');
  fs.writeFileSync(portFile, String(config.port), { mode: 0o600 });
  // Carry on reading any PDF import that was in progress when the app stopped.
  drafts.resumeAll();
  bulk.resume();
  // Rules that run every day at a time (Automation → Rules).
  const rules = new RuleRunner(db, (m) => app.log.warn(m));
  rules.start();
  // Appointments onto Google Calendar, every 15 minutes and soon after a call or a Unitrust read (Settings → Google Calendar).
  // Google Calendar sync is off (removed from Settings); calendar.start() would turn it back on.
  // Twilio's record of each call from the computer (ring and talk time), soon after it ends.
  phone.start();
  // One time: turn upright the sideways or upside-down pages of leads imported before imports did it.
  const t0 = setTimeout(() => void pageChecker.start(false), 5_000);
  t0.unref();
  // Once a week, check that the newest backup restores cleanly into a scratch copy.
  const checkBackups = () => {
    try {
      runBackupCheckIfDue(db, config);
    } catch (e: any) {
      app.log.error({ err: e.message }, 'backup restore check failed to run');
    }
  };
  const t1 = setTimeout(checkBackups, 60_000);
  const t2 = setInterval(checkBackups, 6 * 3600_000);
  t1.unref();
  t2.unref();

  let stopped = false;
  return {
    app,
    db,
    config,
    token,
    url: `${config.publicOrigin ?? `http://127.0.0.1:${config.port}`}/?t=${token}`,
    webBuilt: !!webDir,
    async stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(t1);
      clearInterval(t2);
      clearTimeout(t0);
      pageChecker.stop();
      rules.stop();
      calendar.stop();
      phone.stop();
      drafts.stop();
      bulk.stop();
      await app.close();
      db.close();
      fs.rmSync(pidFile, { force: true });
      fs.rmSync(portFile, { force: true });
    },
  };
}
