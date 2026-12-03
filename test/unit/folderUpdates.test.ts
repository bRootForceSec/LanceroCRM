import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createPublicKey } from 'node:crypto';
import { UPDATE_PUBLIC_KEY } from '../../src/server/core/updateKey.js';
import { extractTarGz } from '../../src/server/core/tar.js';
import { FolderUpdater, afterStart, beforeStart, folderRootFrom, readSignedManifest, type UpdateManifest } from '../../src/server/folderUpdates.js';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `mpcrm-${name}-`));
const keys = generateKeyPairSync('ed25519');
const PUBLIC = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const signed = (m: object) => {
  const bytes = Buffer.from(JSON.stringify(m));
  return { bytes, sig: sign(null, bytes, keys.privateKey).toString('base64') };
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** A .tar.gz of `files` (name → text), made by GNU tar like the release build does. */
function makeTar(files: Record<string, string>, exec: string[] = []): Buffer {
  const src = tmp('tarsrc');
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, name)), { recursive: true });
    fs.writeFileSync(path.join(src, name), text, { mode: exec.includes(name) ? 0o755 : 0o644 });
  }
  const out = path.join(tmp('tarout'), 'x.tar.gz');
  execFileSync('tar', ['-czf', out, '--owner=0', '--group=0', '--numeric-owner', '-C', src, '.']);
  return fs.readFileSync(out);
}

describe('unpacking an update', () => {
  it('writes files and folders, long names included, and keeps "can run"', async () => {
    const long = `${'a'.repeat(60)}/${'b'.repeat(60)}/${'c'.repeat(80)}.js`;
    const dir = tmp('tar');
    fs.writeFileSync(path.join(dir, 'x.tar.gz'), makeTar({ 'dist/server/main.js': 'hi', [long]: 'long', node: '#!' }, ['node']));
    const dest = path.join(dir, 'out');
    expect(await extractTarGz(path.join(dir, 'x.tar.gz'), dest)).toBe(3);
    expect(fs.readFileSync(path.join(dest, 'dist/server/main.js'), 'utf8')).toBe('hi');
    expect(fs.readFileSync(path.join(dest, long), 'utf8')).toBe('long');
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dest, 'node')).mode & 0o111).not.toBe(0);
      expect(fs.statSync(path.join(dest, 'dist/server/main.js')).mode & 0o111).toBe(0);
    }
  });

  it('stops at a name that would land outside the folder', async () => {
    const h = Buffer.alloc(512);
    h.write('../escaped.txt', 0);
    h.write('0000644\0', 100);
    h.write('00000000002\0', 124);
    h.write('0', 156);
    const tar = Buffer.concat([h, Buffer.from('hi'), Buffer.alloc(510), Buffer.alloc(1024)]);
    const dir = tmp('tarbad');
    fs.writeFileSync(path.join(dir, 'x.tar.gz'), gzipSync(tar));
    await expect(extractTarGz(path.join(dir, 'x.tar.gz'), path.join(dir, 'out'))).rejects.toThrow(/outside/);
    expect(fs.existsSync(path.join(dir, 'escaped.txt'))).toBe(false);
  });

  it('refuses a file that is cut short', async () => {
    const dir = tmp('tarshort');
    // A tar header saying 4096 bytes follow, and nothing after it.
    const h = Buffer.alloc(512);
    h.write('a.txt', 0);
    h.write('00000010000\0', 124);
    h.write('0', 156);
    fs.writeFileSync(path.join(dir, 'x.tar.gz'), gzipSync(h));
    await expect(extractTarGz(path.join(dir, 'x.tar.gz'), path.join(dir, 'out'))).rejects.toThrow(/cut short/);
  });
});

describe('the signed update information', () => {
  const m = { version: '1.0.1', node: 'v22.0.0', changes: ['A'], app: { url: 'https://x/app.tar.gz', sha256: 'a'.repeat(64), size: 10 }, runtimes: {} };

  it('reads it when the signature is right', () => {
    const { bytes, sig } = signed(m);
    expect(readSignedManifest(bytes, sig, PUBLIC).version).toBe('1.0.1');
  });

  it('refuses a changed file, another key, or no signature', () => {
    const { bytes, sig } = signed(m);
    const changed = Buffer.from(bytes.toString().replace('1.0.1', '1.0.2'));
    expect(() => readSignedManifest(changed, sig, PUBLIC)).toThrow(/signed/);
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => readSignedManifest(bytes, sig, other)).toThrow(/signed/);
    expect(() => readSignedManifest(bytes, '', PUBLIC)).toThrow(/signed/);
  });

  it('has the release key built in', () => {
    expect(createPublicKey(UPDATE_PUBLIC_KEY!).asymmetricKeyType).toBe('ed25519');
  });

  it('refuses a download that is not https', () => {
    const { bytes, sig } = signed({ ...m, app: { ...m.app, url: 'http://x/app.tar.gz' } });
    expect(() => readSignedManifest(bytes, sig, PUBLIC)).toThrow(/incomplete/);
  });
});

/** A LanceroCRM folder (Program/app, Program/runtime) and a fake Releases page serving `files`. */
function setup(over: Partial<{ version: string; node: string; appTar: Buffer; badHash: boolean; publicKey: string | null }> = {}) {
  const root = tmp('folder');
  const dataDir = path.join(root, 'Data');
  fs.mkdirSync(path.join(root, 'Program/app/dist/server'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Program/runtime/linux-x64'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Program/runtime/linux-x64/node'), 'old node', { mode: 0o755 });
  const appTar = over.appTar ?? makeTar({ 'dist/server/main.js': 'new app' });
  const nodeTar = makeTar({ node: 'new node', LICENSE: 'MIT' }, ['node']);
  const files: Record<string, Buffer> = { 'app.tar.gz': appTar, 'node.tar.gz': nodeTar };
  const manifest: UpdateManifest = {
    version: over.version ?? '1.0.1',
    node: over.node ?? process.version,
    changes: ['Faster call list'],
    app: { url: 'https://releases.test/app.tar.gz', sha256: over.badHash ? 'b'.repeat(64) : sha(appTar), size: appTar.length },
    runtimes: { 'linux-x64': { url: 'https://releases.test/node.tar.gz', sha256: sha(nodeTar), size: nodeTar.length } },
  };
  const { bytes, sig } = signed(manifest);
  files['lancero-update.json'] = bytes;
  files['lancero-update.json.sig'] = Buffer.from(sig);
  const fetchFake = vi.fn(async (url: string | URL | Request) => {
    const body = files[String(url).split('/').pop()!];
    return body ? new Response(new Uint8Array(body)) : new Response('missing', { status: 404 });
  });
  const restart = vi.fn(async () => {});
  const backup = vi.fn(async () => path.join(root, 'backup.zip'));
  const updater = new FolderUpdater({
    root,
    dataDir,
    currentVersion: '1.0.0',
    publicKey: over.publicKey === undefined ? PUBLIC : over.publicKey,
    backup,
    restart,
    log: () => {},
    fetch: fetchFake as unknown as typeof fetch,
    manifestUrl: 'https://releases.test/lancero-update.json',
  });
  const state = (n: string) => JSON.parse(fs.readFileSync(path.join(dataDir, 'update', `${n}.json`), 'utf8'));
  return { root, dataDir, updater, restart, backup, state, fetchFake };
}

describe('the folder updater', () => {
  it('builds Program-next from a newer signed version, keeping this Node when it is the same', async () => {
    const t = setup();
    await t.updater.check();
    const next = path.join(t.root, 'Program-next');
    expect(fs.readFileSync(path.join(next, 'app/dist/server/main.js'), 'utf8')).toBe('new app');
    expect(fs.readFileSync(path.join(next, 'runtime/linux-x64/node'), 'utf8')).toBe('old node');
    expect(fs.readFileSync(path.join(next, 'version.txt'), 'utf8').trim()).toBe('1.0.1');
    expect(t.updater.status().staged).toMatchObject({ commit: '1.0.1', from: '1.0.0', changes: ['Faster call list'] });
    expect(t.state('check')).toMatchObject({ ok: true, latest: '1.0.1' });
    expect(fs.existsSync(path.join(t.root, 'Program-next.part'))).toBe(false);
    // Checking again doesn't download it again.
    const calls = t.fetchFake.mock.calls.length;
    await t.updater.check();
    expect(t.fetchFake.mock.calls.length).toBe(calls + 2);
  });

  it('fetches Node too when the update needs another version of it', async () => {
    const t = setup({ node: 'v99.0.0' });
    await t.updater.check();
    const node = path.join(t.root, 'Program-next/runtime/linux-x64/node');
    expect(fs.readFileSync(node, 'utf8')).toBe('new node');
    if (process.platform !== 'win32') expect(fs.statSync(node).mode & 0o111).not.toBe(0);
  });

  it('installs nothing from a download that does not match, and says why', async () => {
    const t = setup({ badHash: true });
    await expect(t.updater.check()).rejects.toThrow(/match/);
    expect(fs.existsSync(path.join(t.root, 'Program-next'))).toBe(false);
    expect(t.updater.status().staged).toBeNull();
    expect(t.state('check')).toMatchObject({ ok: false });
  });

  it('leaves the same or an older version alone', async () => {
    const t = setup({ version: '1.0.0' });
    await t.updater.check();
    expect(fs.existsSync(path.join(t.root, 'Program-next'))).toBe(false);
    expect(t.state('check')).toMatchObject({ ok: true, latest: '1.0.0' });
  });

  it('skips a version that already failed to start here', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.dataDir, 'update'), { recursive: true });
    fs.writeFileSync(path.join(t.dataDir, 'update/apply.json'), JSON.stringify({ ok: false, rolled_back: true, from: '1.0.0', to: '1.0.1', at: 'x' }));
    await t.updater.check();
    expect(fs.existsSync(path.join(t.root, 'Program-next'))).toBe(false);
  });

  it('says updates are not set up until there is a key', async () => {
    const t = setup({ publicKey: null });
    await expect(t.updater.check()).rejects.toThrow(/set up/);
    expect(t.fetchFake).not.toHaveBeenCalled();
  });

  it('takes a backup, remembers it, and restarts to install', async () => {
    const t = setup();
    await t.updater.check();
    await t.updater.apply();
    expect(t.backup).toHaveBeenCalled();
    expect(t.state('pending')).toMatchObject({ from: '1.0.0', to: '1.0.1', backup: path.join(t.root, 'backup.zip') });
    expect(t.restart).toHaveBeenCalled();
  });

  it('does not restart when the backup fails', async () => {
    const t = setup();
    await t.updater.check();
    t.backup.mockRejectedValueOnce(new Error('disk full'));
    await expect(t.updater.apply()).rejects.toThrow(/disk full/);
    expect(t.restart).not.toHaveBeenCalled();
    expect(t.state('apply')).toMatchObject({ ok: false, to: '1.0.1' });
  });
});

describe('starting after an update', () => {
  const folder = () => {
    const root = tmp('start');
    fs.mkdirSync(path.join(root, 'Program'), { recursive: true });
    const p = { root, dataDir: path.join(root, 'Data') };
    fs.mkdirSync(path.join(p.dataDir, 'update'), { recursive: true });
    const backup = path.join(root, 'backup.zip');
    fs.writeFileSync(backup, 'x');
    fs.writeFileSync(path.join(p.dataDir, 'update/pending.json'), JSON.stringify({ from: '1.0.0', to: '1.0.1', backup, changes: ['A'] }));
    const apply = () => JSON.parse(fs.readFileSync(path.join(p.dataDir, 'update/apply.json'), 'utf8'));
    return { p, backup, apply };
  };

  it('records an update that started, and clears its marker', () => {
    const f = folder();
    fs.writeFileSync(path.join(f.p.root, 'Program/UPDATED'), '');
    const note = beforeStart(f.p, '1.0.1', () => {}, () => {});
    expect(note).toBe('updated');
    afterStart(f.p, '1.0.1', note);
    expect(fs.existsSync(path.join(f.p.root, 'Program/UPDATED'))).toBe(false);
    expect(f.apply()).toMatchObject({ ok: true, from: '1.0.0', to: '1.0.1', changes: ['A'] });
    expect(fs.existsSync(path.join(f.p.dataDir, 'update/pending.json'))).toBe(false);
  });

  it('puts the backup back after going back to the version before', () => {
    const f = folder();
    fs.writeFileSync(path.join(f.p.root, 'Program/ROLLED_BACK'), '');
    const restore = vi.fn();
    expect(beforeStart(f.p, '1.0.0', restore, () => {})).toBe('rolled_back');
    expect(restore).toHaveBeenCalledWith(f.backup);
    expect(f.apply()).toMatchObject({ ok: false, rolled_back: true, from: '1.0.0', to: '1.0.1' });
    expect(f.apply().error).toMatch(/exactly as it was/);
    expect(fs.existsSync(path.join(f.p.root, 'Program/ROLLED_BACK'))).toBe(false);
  });

  it('is an ordinary start with no markers', () => {
    const f = folder();
    expect(beforeStart(f.p, '1.0.0', () => {}, () => {})).toBe('none');
  });

  it('knows a LanceroCRM folder from where the server runs', () => {
    const f = folder();
    fs.mkdirSync(path.join(f.p.root, 'Program/runtime'));
    expect(folderRootFrom(path.join(f.p.root, 'Program/app/dist/server'))).toBe(f.p.root);
    expect(folderRootFrom(path.join(f.p.root, 'elsewhere/app/dist/server'))).toBeNull();
  });
});
