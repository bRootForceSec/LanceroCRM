import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { UpdateProvider, UpdateStatus } from './updates.js';
import { extractTarGz } from './core/tar.js';
import { REPO, compareVersions } from '../shared/version.js';

// The LanceroCRM folder updates itself from this repository's Releases page.
//
// Each release carries lancero-update.json (the version, its changes, and the app's and Node's files with their
// sha256) and lancero-update.json.sig, signed with the key in core/updateKey.ts. The CRM checks now and then, and when
// there's a newer signed version it downloads it and builds the new Program folder beside the old one, as
// Program-next (with a READY file last, so a half-built one never counts). "Restart now" takes a backup and quits
// with RESTART_CODE; the Start file then, with nothing in Program running, moves Program to Program-prev and
// Program-next to Program (READY becomes UPDATED), and starts it. The new version deletes UPDATED once it's
// listening. If it quits with an error before that, the Start file puts Program-prev back, leaves ROLLED_BACK in it,
// and starts that; the old version then puts back the pre-update backup (the new one may have changed the database).

/** The exit code that asks the Start file to start the CRM again (and put in a ready update first). */
export const RESTART_CODE = 76;
export const MANIFEST = 'lancero-update.json';
const RELEASES = `https://github.com/${REPO.owner}/${REPO.repo}/releases`;
/** How often the folder looks for a new version. */
export const CHECK_EVERY_MS = 6 * 3600_000;

export interface UpdateFile {
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateManifest {
  version: string;
  /** The Node version the app was built and tested with (process.version, "v22.23.5"). */
  node: string;
  changes: string[];
  app: UpdateFile;
  /** Node for each system, by the folder under Program/runtime. Fetched only when `node` is new. */
  runtimes: Record<string, UpdateFile>;
}

/** The manifest, if `sig` (base64) is the update key's signature of exactly these bytes. Throws otherwise. */
export function readSignedManifest(bytes: Buffer, sig: string, publicKey: string): UpdateManifest {
  let ok = false;
  try {
    ok = verify(null, bytes, createPublicKey(publicKey), Buffer.from(sig.trim(), 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) throw new Error("the update isn't signed with LanceroCRM's key, so it wasn't installed");
  const m = JSON.parse(bytes.toString('utf8')) as UpdateManifest;
  const file = (f: UpdateFile | undefined) => !!f && typeof f.url === 'string' && f.url.startsWith('https://') && /^[0-9a-f]{64}$/.test(f.sha256) && f.size > 0;
  if (typeof m.version !== 'string' || typeof m.node !== 'string' || !file(m.app) || typeof m.runtimes !== 'object' || !Object.values(m.runtimes).every(file)) {
    throw new Error('the update information is incomplete');
  }
  m.changes = Array.isArray(m.changes) ? m.changes.filter((c) => typeof c === 'string').slice(0, 30) : [];
  return m;
}

/** Where things are: the folder (with Program/ in it) and its Data folder. */
export interface FolderPaths {
  root: string;
  dataDir: string;
}

const programDir = (p: FolderPaths) => path.join(p.root, 'Program');
const nextDir = (p: FolderPaths) => path.join(p.root, 'Program-next');
const stateFile = (p: FolderPaths, name: string) => path.join(p.dataDir, 'update', `${name}.json`);

type Staged = NonNullable<UpdateStatus['staged']>;
type LastApply = NonNullable<UpdateStatus['last_apply']>;
interface Pending {
  from: string;
  to: string;
  backup: string;
  changes: string[];
}

function readJson<T>(f: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(f: string, v: unknown) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 });
}

/** The folder the running app is in, if it's a LanceroCRM folder (dist/server → dist → app → Program → the folder). */
export function folderRootFrom(serverDir: string): string | null {
  const program = path.resolve(serverDir, '../../..');
  return path.basename(program) === 'Program' && fs.existsSync(path.join(program, 'runtime')) ? path.dirname(program) : null;
}

export type StartNote =
  /** An ordinary start. */
  | 'none'
  /** The first start of a just-installed update. */
  | 'updated'
  /** The update didn't start, so the Start file put the version before back (and its backup was put back here). */
  | 'rolled_back';

/**
 * Before the database opens: if the Start file just went back to this version because the update didn't start, put
 * back the backup taken just before the update, and remember what happened. Says which kind of start this is.
 */
export function beforeStart(p: FolderPaths, current: string, restore: (backup: string) => void, log: (m: string) => void): StartNote {
  const program = programDir(p);
  const pending = readJson<Pending>(stateFile(p, 'pending'));
  if (fs.existsSync(path.join(program, 'ROLLED_BACK'))) {
    let error = `Version ${pending?.to ?? 'the new version'} didn't start, so the version you had before (${current}) was put back.`;
    if (pending && pending.from === current && fs.existsSync(pending.backup)) {
      try {
        restore(pending.backup);
        error += ' Your data is exactly as it was before the update.';
      } catch (e) {
        error += ` Putting your data back as it was failed (${(e as Error).message}); the backup is ${pending.backup}.`;
      }
    }
    log(error);
    writeJson(stateFile(p, 'apply'), { ok: false, rolled_back: true, from: current, to: pending?.to ?? '', error, at: new Date().toISOString() } satisfies LastApply);
    fs.rmSync(stateFile(p, 'pending'), { force: true });
    fs.rmSync(path.join(program, 'ROLLED_BACK'), { force: true });
    return 'rolled_back';
  }
  return fs.existsSync(path.join(program, 'UPDATED')) ? 'updated' : 'none';
}

/** Once the CRM is listening: an update that just started is in, so the Start file mustn't undo it. */
export function afterStart(p: FolderPaths, current: string, note: StartNote) {
  if (note !== 'updated') return;
  const pending = readJson<Pending>(stateFile(p, 'pending'));
  writeJson(stateFile(p, 'apply'), { ok: true, from: pending?.from ?? null, to: current, changes: pending?.changes ?? [], at: new Date().toISOString() } satisfies LastApply);
  fs.rmSync(stateFile(p, 'pending'), { force: true });
  fs.rmSync(path.join(programDir(p), 'UPDATED'), { force: true });
}

export interface FolderUpdaterOptions extends FolderPaths {
  currentVersion: string;
  /** The update key (PEM). Null: updates aren't set up, and checks say so. */
  publicKey: string | null;
  /** Takes a backup before an update and returns its file. Throws if it can't, which stops the update. */
  backup(): Promise<string>;
  /** Stops the CRM and quits with RESTART_CODE. */
  restart(): Promise<void>;
  log(m: string): void;
  fetch?: typeof fetch;
  /** Where lancero-update.json is (tests). */
  manifestUrl?: string;
}

export class FolderUpdater implements UpdateProvider {
  private checking: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];
  private fetch: typeof fetch;

  constructor(private o: FolderUpdaterOptions) {
    this.fetch = o.fetch ?? fetch;
  }

  status(): Pick<UpdateStatus, 'staged' | 'last_check' | 'last_apply'> {
    const staged = readJson<Staged>(path.join(nextDir(this.o), 'READY'));
    return {
      staged: staged && compareVersions(staged.commit, this.o.currentVersion) > 0 ? staged : null,
      last_check: readJson(stateFile(this.o, 'check')),
      last_apply: readJson(stateFile(this.o, 'apply')),
    };
  }

  /**
   * Checks a couple of minutes after start, then every few hours. A ready update left alone installs itself between
   * 3 and 4 AM, like the desktop app's.
   */
  start(firstAfterMs = 2 * 60_000) {
    const run = () => void this.check().catch(() => {}); // check() records its own failure for Settings to show
    const overnight = () => {
      if (new Date().getHours() === 3 && this.status().staged) void this.apply().catch((e) => this.o.log(`The overnight update didn't install: ${(e as Error).message}`));
    };
    const a = setTimeout(run, firstAfterMs);
    const b = setInterval(run, CHECK_EVERY_MS);
    const c = setInterval(overnight, 10 * 60_000);
    for (const t of [a, b, c]) t.unref();
    this.timers.push(a, b, c);
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  check(): Promise<void> {
    this.checking ??= this.checkNow().finally(() => (this.checking = null));
    return this.checking;
  }

  private async checkNow() {
    const at = () => new Date().toISOString();
    try {
      if (!this.o.publicKey) throw new Error("updates aren't set up in this version yet");
      const url = this.o.manifestUrl ?? `${RELEASES}/latest/download/${MANIFEST}`;
      const [bytes, sig] = await Promise.all([this.get(url), this.get(`${url}.sig`)]);
      const m = readSignedManifest(bytes, sig.toString('utf8'), this.o.publicKey);
      // A version that already failed to start here is skipped; the next one is tried.
      const failed = readJson<LastApply>(stateFile(this.o, 'apply'));
      const skip = failed && !failed.ok && failed.to === m.version;
      const staged = this.status().staged;
      if (compareVersions(m.version, this.o.currentVersion) > 0 && !skip && staged?.commit !== m.version) {
        this.o.log(`Downloading version ${m.version}...`);
        await this.stage(m);
        this.o.log(`Version ${m.version} is ready. Restart from the bar at the top of the CRM to install it.`);
      }
      writeJson(stateFile(this.o, 'check'), { ok: true, latest: m.version, at: at() });
    } catch (e) {
      const error = (e as Error).message;
      writeJson(stateFile(this.o, 'check'), { ok: false, error, at: at() });
      throw e;
    }
  }

  private async get(url: string): Promise<Buffer> {
    const r = await this.fetch(url, { redirect: 'follow' });
    if (!r.ok) throw new Error(`couldn't reach the Releases page (${r.status} for ${path.basename(new URL(url).pathname)})`);
    return Buffer.from(await r.arrayBuffer());
  }

  /** Downloads `f` to `to`, checking its size and sha256 as it goes. */
  private async download(f: UpdateFile, to: string) {
    const r = await this.fetch(f.url, { redirect: 'follow' });
    if (!r.ok || !r.body) throw new Error(`couldn't download the update (${r.status})`);
    const hash = createHash('sha256');
    let size = 0;
    await pipeline(
      Readable.fromWeb(r.body as import('node:stream/web').ReadableStream),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const c of chunks) {
          size += c.length;
          if (size > f.size) throw new Error('the update download is bigger than it should be');
          hash.update(c);
          yield c;
        }
      },
      fs.createWriteStream(to, { mode: 0o600 }),
    );
    if (size !== f.size || hash.digest('hex') !== f.sha256) throw new Error("the update download doesn't match what was signed");
  }

  /** Builds Program-next from the manifest: the new app, and Node (new if it changed, otherwise this folder's). */
  private async stage(m: UpdateManifest) {
    const program = programDir(this.o);
    const tmp = path.join(this.o.root, 'Program-next.part');
    const downloads = path.join(this.o.dataDir, 'update', 'downloads');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(downloads, { recursive: true, force: true });
    fs.mkdirSync(downloads, { recursive: true, mode: 0o700 });
    try {
      const appTar = path.join(downloads, 'app.tar.gz');
      await this.download(m.app, appTar);
      await extractTarGz(appTar, path.join(tmp, 'app'));
      if (!fs.existsSync(path.join(tmp, 'app', 'dist', 'server', 'main.js'))) throw new Error('the update has no app in it');
      const runtimes = fs.readdirSync(path.join(program, 'runtime'));
      if (m.node === process.version) {
        fs.cpSync(path.join(program, 'runtime'), path.join(tmp, 'runtime'), { recursive: true });
      } else {
        // Every system the folder has, so a folder copied to another computer keeps working.
        for (const dir of runtimes) {
          const f = m.runtimes[dir];
          if (!f) throw new Error(`the update has no Node for ${dir}`);
          const tar = path.join(downloads, `${dir}.tar.gz`);
          await this.download(f, tar);
          await extractTarGz(tar, path.join(tmp, 'runtime', dir));
        }
      }
      fs.writeFileSync(path.join(tmp, 'version.txt'), `${m.version}\n`);
      fs.writeFileSync(path.join(tmp, 'READY'), JSON.stringify({ commit: m.version, from: this.o.currentVersion, changes: m.changes, at: new Date().toISOString() } satisfies Staged));
      fs.rmSync(nextDir(this.o), { recursive: true, force: true });
      fs.renameSync(tmp, nextDir(this.o));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(downloads, { recursive: true, force: true });
    }
  }

  async apply() {
    const staged = this.status().staged;
    if (!staged) throw new Error('there is no update ready to install');
    let backup: string;
    try {
      backup = await this.o.backup();
    } catch (e) {
      const error = `The update wasn't installed, because the backup before it failed: ${(e as Error).message}`;
      writeJson(stateFile(this.o, 'apply'), { ok: false, from: this.o.currentVersion, to: staged.commit, error, at: new Date().toISOString() } satisfies LastApply);
      throw new Error(error);
    }
    writeJson(stateFile(this.o, 'pending'), { from: this.o.currentVersion, to: staged.commit, backup, changes: staged.changes } satisfies Pending);
    this.o.log(`Installing version ${staged.commit}. The CRM restarts in a moment.`);
    this.stop();
    await this.o.restart();
  }
}
