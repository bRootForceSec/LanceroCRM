// Builds the LanceroCRM folder: one zip that runs on Windows, Mac and Linux. Run after `npm run build`, on Linux
// (it uses tar, unzip and zip). The repo holds the recipe (folder/ and this script); the zip goes on the Releases page.
//
//   LanceroCRM/
//     Start (Windows).bat, Start (Mac).command, Start (Linux).sh, READ ME FIRST.txt   from folder/
//     Program/app/       dist/ (no desktop app) and the production node_modules, the same on every system
//                        (better-sqlite3 carries its own prebuilt binary for each system and picks it when it loads)
//     Program/runtime/   Node for each system, the same version this build runs on, checked against nodejs.org's sums
//
// Output: release/LanceroCRM-<version>.zip. Downloads are kept in build/node-cache.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const NODE_VERSION = process.version; // e.g. v22.23.5
const RUNTIMES = [
  { dir: 'win-x64', dist: 'win-x64', ext: 'zip', bin: 'node.exe' },
  { dir: 'mac-arm64', dist: 'darwin-arm64', ext: 'tar.gz', bin: 'bin/node' },
  { dir: 'mac-x64', dist: 'darwin-x64', ext: 'tar.gz', bin: 'bin/node' },
  { dir: 'linux-x64', dist: 'linux-x64', ext: 'tar.xz', bin: 'bin/node' },
];

const root = process.cwd();
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const work = path.join(root, 'build', 'folder');
const out = path.join(work, 'LanceroCRM');
const cache = path.join(root, 'build', 'node-cache');
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts });
const say = (m) => process.stdout.write(`${m}\n`);

if (!fs.existsSync('dist/server/main.js') || !fs.existsSync('dist/web/index.html')) {
  throw new Error('build the app first: npm run build');
}

fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'Program', 'app'), { recursive: true });

// ---------- the Start files and the read-me ----------
for (const f of fs.readdirSync('folder')) {
  const from = path.join('folder', f);
  const to = path.join(out, f);
  let text = fs.readFileSync(from, 'utf8');
  // Windows files need Windows line endings whatever the checkout did; the others need Unix ones.
  text = text.replace(/\r\n/g, '\n');
  if (/\.(bat|txt)$/.test(f)) text = text.replace(/\n/g, '\r\n');
  fs.writeFileSync(to, text, { mode: /\.(command|sh)$/.test(f) ? 0o755 : 0o644 });
}

// ---------- the app ----------
say('Copying the app...');
const app = path.join(out, 'Program', 'app');
fs.cpSync('dist', path.join(app, 'dist'), { recursive: true, filter: (src) => !src.startsWith(path.join('dist', 'desktop')) });
for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(f, path.join(app, f));
// Production packages only. No install scripts: better-sqlite3's prebuilt binaries are already in its package. No
// optional packages: the only one is pdfjs's canvas, which the server doesn't use and npm would only fetch for Linux.
run('npm', ['ci', '--omit=dev', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: app });
const prebuilds = path.join(app, 'node_modules', 'better-sqlite3', 'prebuilds');
for (const t of ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64']) {
  if (!fs.existsSync(path.join(prebuilds, `${t}.node`))) throw new Error(`better-sqlite3 has no prebuilt binary for ${t}`);
}

// ---------- Node for each system ----------
fs.mkdirSync(cache, { recursive: true });
const base = `https://nodejs.org/dist/${NODE_VERSION}`;
async function download(url, file) {
  if (fs.existsSync(file)) return;
  say(`Downloading ${url}`);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  fs.writeFileSync(`${file}.part`, Buffer.from(await r.arrayBuffer()));
  fs.renameSync(`${file}.part`, file);
}
const sumsFile = path.join(cache, `SHASUMS256-${NODE_VERSION}.txt`);
await download(`${base}/SHASUMS256.txt`, sumsFile);
const sums = new Map(fs.readFileSync(sumsFile, 'utf8').trim().split('\n').map((l) => l.trim().split(/\s+/).reverse()));

for (const r of RUNTIMES) {
  const name = `node-${NODE_VERSION}-${r.dist}`;
  const archive = `${name}.${r.ext}`;
  const file = path.join(cache, archive);
  await download(`${base}/${archive}`, file);
  const sha = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (sums.get(archive) !== sha) {
    fs.rmSync(file, { force: true });
    throw new Error(`${archive} doesn't match nodejs.org's checksum`);
  }
  const tmp = path.join(work, 'tmp', r.dir);
  fs.mkdirSync(tmp, { recursive: true });
  if (r.ext === 'zip') run('unzip', ['-q', '-o', file, `${name}/${r.bin}`, `${name}/LICENSE`, '-d', tmp]);
  else run('tar', ['-xf', file, '-C', tmp, `${name}/${r.bin}`, `${name}/LICENSE`]);
  const dest = path.join(out, 'Program', 'runtime', r.dir);
  fs.mkdirSync(dest, { recursive: true });
  const exe = path.join(dest, path.basename(r.bin));
  fs.copyFileSync(path.join(tmp, name, r.bin), exe);
  fs.chmodSync(exe, 0o755);
  fs.copyFileSync(path.join(tmp, name, 'LICENSE'), path.join(dest, 'LICENSE'));
}
fs.rmSync(path.join(work, 'tmp'), { recursive: true, force: true });
fs.writeFileSync(path.join(out, 'Program', 'version.txt'), `${version}\n`);

// ---------- the zip ----------
fs.mkdirSync('release', { recursive: true });
const zip = path.join(root, 'release', `LanceroCRM-${version}.zip`);
fs.rmSync(zip, { force: true });
say('Zipping...');
// -X leaves out extra file attributes; Unix permissions (the Start files' "can run") are kept.
run('zip', ['-r', '-q', '-X', '-9', zip, 'LanceroCRM'], { cwd: work });
say(`Built ${path.relative(root, zip)} (${(fs.statSync(zip).size / 1e6).toFixed(0)} MB) with Node ${NODE_VERSION}`);
