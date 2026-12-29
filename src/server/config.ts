import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

// All settings come from environment variables (or a 0600 env file loaded by the start script).
// Nothing machine-specific is hard-coded beyond the default data folder for each system.

export interface Config {
  dataDir: string;
  dbFile: string;
  /** Where backups go now: the folder saved in Settings → Backups (see `applySavedBackupFolder` in backup.ts), else `defaultBackupDir`. */
  backupDir: string;
  /** Where backups go when no folder is saved: MPCRM_BACKUP_DIR, or the install's own place. */
  defaultBackupDir: string;
  /** MPCRM_BACKUP_DIR is set, so it wins and the folder can't be changed in Settings. */
  backupDirFromEnv: boolean;
  importsDir: string;
  /** Calls recorded on this computer (Settings → Calling, "Record calls"), one file per dial. */
  recordingsDir: string;
  host: string;
  port: number;
  backupKeep: number;
  backupAgeRecipient: string | null;
  /** The Linux service's install folder (MPCRM_APP_DIR). Null when started by hand or by the desktop app. */
  appDir: string | null;
  /**
   * Started from the LanceroCRM folder (MPCRM_FOLDER=1, set by its Start files): the console shows a readable live log,
   * the browser opens on the CRM, and backups go outside the folder.
   */
  folder: boolean;
  /** Open the browser on start (folder only). MPCRM_OPEN_BROWSER=0 turns it off, for tests. */
  openBrowser: boolean;
  /**
   * The address other computers open the CRM at, through a proxy on this computer such as Tailscale Serve
   * (MPCRM_PUBLIC_URL, for example https://crm-host.tail1234.ts.net). Its host and origin are let through as well as
   * 127.0.0.1's; the server itself still listens on 127.0.0.1 only. Null when unset.
   */
  publicOrigin: string | null;
  /** Make the nightly backup from the server itself (MPCRM_NIGHTLY_BACKUP=1, for Docker). The folder and desktop app always do. */
  nightlyBackup: boolean;
}

/** Where the folder's backups go unless MPCRM_BACKUP_DIR says otherwise: outside the folder, so replacing or deleting it can't take them. */
export const folderBackupDir = (home = os.homedir()) => path.join(home, 'LanceroCRM Backups');

/**
 * Where the data folder is when MPCRM_DATA_DIR isn't set.
 * Windows and Mac: "Mortgage CRM" in your home folder (not Documents or Desktop, which are often synced to the cloud).
 * Linux: still ~/.local/share/mpcrm, which the systemd install and its scripts expect, until installs move to the desktop app.
 */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
  if (platform === 'win32' || platform === 'darwin') return path.join(home, 'Mortgage CRM');
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'mpcrm');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.MPCRM_DATA_DIR || defaultDataDir(env));
  const port = Number(env.MPCRM_PORT || 5170);
  const folder = env.MPCRM_FOLDER === '1';
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('MPCRM_PORT must be 1024-65535');
  const backupDir = path.resolve(env.MPCRM_BACKUP_DIR || (folder ? folderBackupDir() : path.join(dataDir, 'backups')));
  return {
    dataDir,
    dbFile: path.join(dataDir, 'crm.sqlite'),
    backupDir,
    defaultBackupDir: backupDir,
    backupDirFromEnv: !!env.MPCRM_BACKUP_DIR,
    importsDir: path.join(dataDir, 'imports'),
    recordingsDir: path.join(dataDir, 'recordings'),
    // Deliberately loopback only. Exposing the UI to the network needs authentication first (plan §9.9).
    host: '127.0.0.1',
    port,
    backupKeep: backupKeepFrom(env.MPCRM_BACKUP_KEEP),
    backupAgeRecipient: env.MPCRM_BACKUP_AGE_RECIPIENT || null,
    appDir: env.MPCRM_APP_DIR ? path.resolve(env.MPCRM_APP_DIR) : null,
    folder,
    openBrowser: folder && env.MPCRM_OPEN_BROWSER !== '0',
    publicOrigin: publicOriginFrom(env.MPCRM_PUBLIC_URL),
    nightlyBackup: env.MPCRM_NIGHTLY_BACKUP === '1',
  };
}

/** MPCRM_PUBLIC_URL as an origin (https://host[:port]). Only a bare address: no path, query or user name. */
export function publicOriginFrom(raw: string | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`MPCRM_PUBLIC_URL must be an address like https://crm-host.tail1234.ts.net (got ${raw})`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('MPCRM_PUBLIC_URL must start with https:// or http://');
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error('MPCRM_PUBLIC_URL must be only the address, with nothing after the host name');
  }
  return u.origin;
}

/** How many backups to keep. A bad value must never make pruning delete every backup, so it falls back instead of failing. */
function backupKeepFrom(raw: string | undefined): number {
  if (!raw) return 30;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    console.warn(`MPCRM_BACKUP_KEEP=${raw} is not a whole number; keeping 30 backups`);
    return 30;
  }
  if (n < 1) {
    console.warn(`MPCRM_BACKUP_KEEP=${raw} is below 1; keeping 1 backup`);
    return 1;
  }
  return n;
}

export function ensureDirs(c: Config) {
  for (const d of [c.dataDir, c.backupDir, c.importsDir, c.recordingsDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
  }
}

/** Per-install access token. Stored 0600; required on every API request (via cookie). */
export function loadOrCreateToken(c: Config): string {
  const f = path.join(c.dataDir, 'access-token');
  if (fs.existsSync(f)) {
    const t = fs.readFileSync(f, 'utf8').trim();
    if (t.length >= 32) return t;
  }
  const t = randomBytes(32).toString('base64url');
  fs.writeFileSync(f, t, { mode: 0o600 });
  return t;
}

export function rotateToken(c: Config): string {
  fs.rmSync(path.join(c.dataDir, 'access-token'), { force: true });
  return loadOrCreateToken(c);
}
