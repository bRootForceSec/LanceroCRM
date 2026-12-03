import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Reads the updater's state files (scripts/mpcrm-update.mjs) and asks systemd to run it.
// When the app was started by hand (npm start / npm run dev) there is no MPCRM_APP_DIR and updates are "not managed".

export interface BuildInfo {
  commit: string;
  /** package.json version; release builds stamp it (for example 0.2.57). */
  version?: string;
  built_at: string | null;
}

/** How this copy runs: the desktop app, the Linux background service, the LanceroCRM folder, or started by hand (npm start). */
export type Runtime = 'desktop' | 'service' | 'folder' | 'manual';

export interface UpdateStatus {
  managed: boolean;
  runtime: Runtime;
  current: BuildInfo;
  staged: { commit: string; from: string | null; changes: string[]; at: string } | null;
  last_check: { ok: boolean; error?: string; latest?: string; at: string } | null;
  last_apply: { ok: boolean; from: string | null; to: string; error?: string; rolled_back?: boolean; changes?: string[]; at: string } | null;
}

export type Runner = (unit: string) => Promise<void>;

/** The desktop app's updater (src/desktop/updater.ts) or the folder's (folderUpdates.ts). Their versions go in the `commit` fields. */
export interface UpdateProvider {
  status(): Pick<UpdateStatus, 'staged' | 'last_check' | 'last_apply'>;
  check(): Promise<void>;
  apply(): Promise<void>;
}

/** Starts a systemd user unit without waiting for it to finish. */
export const systemdRunner: Runner = (unit) =>
  new Promise((resolve, reject) => {
    const child = spawn('systemctl', ['--user', 'start', '--no-block', unit], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `systemctl exited with ${code}`))));
  });

export function readBuildInfo(file: string): BuildInfo {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { commit: String(j.commit || 'dev'), version: j.version ? String(j.version) : undefined, built_at: j.built_at ?? null };
  } catch {
    return { commit: 'dev', built_at: null };
  }
}

function readJson<T>(f: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as T;
  } catch {
    return null;
  }
}

export class Updates {
  constructor(
    private appDir: string | null,
    readonly build: BuildInfo,
    private run: Runner = systemdRunner,
    private runtimeHint?: Runtime,
    private provider?: UpdateProvider,
  ) {}

  get runtime(): Runtime {
    return this.runtimeHint ?? (this.appDir ? 'service' : 'manual');
  }

  get managed() {
    return this.appDir !== null || !!this.provider;
  }

  status(): UpdateStatus {
    if (this.provider) return { managed: true, runtime: this.runtime, current: this.build, ...this.provider.status() };
    if (!this.appDir) return { managed: false, runtime: this.runtime, current: this.build, staged: null, last_check: null, last_apply: null };
    const s = (n: string) => path.join(this.appDir!, 'state', `${n}.json`);
    const staged = readJson<UpdateStatus['staged']>(s('staged'));
    return {
      managed: true,
      runtime: this.runtime,
      current: this.build,
      // A staged version equal to the running one has just been installed.
      staged: staged && staged.commit !== this.build.commit ? staged : null,
      last_check: readJson(s('check')),
      last_apply: readJson(s('apply')),
    };
  }

  async apply() {
    if (this.provider) {
      if (!this.provider.status().staged) throw new Error('there is no update ready to install');
      // Installing stops this server, which waits for open requests, so answer first and start a moment later.
      const provider = this.provider;
      setTimeout(() => provider.apply().catch((e) => console.error(`update failed: ${e.message}`)), 300);
      return;
    }
    if (!this.appDir) throw new Error('updates are not set up on this copy (it was started by hand)');
    if (!this.status().staged) throw new Error('there is no update ready to install');
    await this.run('mpcrm-apply.service');
  }

  async check() {
    if (this.provider) return this.provider.check();
    if (!this.appDir) throw new Error('updates are not set up on this copy (it was started by hand)');
    await this.run('mpcrm-update.service');
  }
}
