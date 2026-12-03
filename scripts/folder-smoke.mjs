// Checks the LanceroCRM folder zip works: unzips it somewhere new, runs "Start (Linux).sh" as an agent would (no
// browser), and checks the CRM answers, signs in with the Start file's one-time code, made its Data folder, writes
// its log, and that a second Start sees the first. Run on Linux after scripts/build-folder.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const zip = path.resolve('release', `LanceroCRM-${version}.zip`);
const PORT = 5189;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lancero-smoke-'));
const say = (m) => process.stdout.write(`${m}\n`);
const fail = (m) => {
  throw new Error(m);
};

execFileSync('unzip', ['-q', zip, '-d', tmp]);
const folder = path.join(tmp, 'LanceroCRM');
for (const f of ['Start (Windows).bat', 'Start (Mac).command', 'Start (Linux).sh', 'READ ME FIRST.txt', 'Program/runtime/win-x64/node.exe', 'Program/runtime/mac-arm64/node', 'Program/runtime/mac-x64/node']) {
  if (!fs.existsSync(path.join(folder, f))) fail(`missing from the zip: ${f}`);
}
for (const f of ['Start (Mac).command', 'Start (Linux).sh', 'Program/runtime/mac-arm64/node', 'Program/runtime/linux-x64/node']) {
  if (!(fs.statSync(path.join(folder, f)).mode & 0o100)) fail(`${f} can't run (no execute permission in the zip)`);
}
if (!fs.readFileSync(path.join(folder, 'Start (Windows).bat'), 'utf8').includes('\r\n')) fail('Start (Windows).bat needs Windows line endings');

// HOME is the temp folder, so the backups folder (outside the CRM folder) lands there too.
const env = { ...process.env, HOME: tmp, MPCRM_PORT: String(PORT), MPCRM_OPEN_BROWSER: '0' };
// Its own process group, so stopping it stops the CRM under the Start file too.
const start = () => spawn('sh', [path.join(folder, 'Start (Linux).sh')], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
const server = start();
let out = '';
server.stdout.on('data', (d) => (out += d));
server.stderr.on('data', (d) => (out += d));

async function waitFor(check, what, ms = 30_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  fail(`${what} didn't happen. The console said:\n${out}`);
}

try {
  await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok, 'the CRM answering');
  const health = await (await fetch(`http://127.0.0.1:${PORT}/healthz`)).json();
  say(`Answering: version ${health.version} (${health.commit})`);
  const data = path.join(folder, 'Data');
  for (const f of ['crm.sqlite', 'access-token', 'server.port', path.join('logs', 'crm.log')]) {
    if (!fs.existsSync(path.join(data, f))) fail(`Data/${f} wasn't made`);
  }
  if (!out.includes('LanceroCRM is running')) fail(`the console didn't show the banner:\n${out}`);
  if (!fs.existsSync(path.join(tmp, 'LanceroCRM Backups'))) fail('the backups folder outside the CRM folder wasn\'t made');

  // The one-time code: what the Start file opens the browser with. It signs in once.
  const code = (await import(path.join(folder, 'Program/app/dist/server/core/launchCode.js'))).writeLaunchCode(data);
  const first = await fetch(`http://127.0.0.1:${PORT}/?c=${code}`, { redirect: 'manual' });
  if (first.status !== 303 || !first.headers.get('set-cookie')?.includes('mpcrm_session=')) fail(`the one-time code didn't sign in (${first.status})`);
  const cookie = first.headers.get('set-cookie').split(';')[0];
  const again = await fetch(`http://127.0.0.1:${PORT}/?c=${code}`, { redirect: 'manual' });
  if (again.status !== 403) fail(`the one-time code worked twice (${again.status})`);
  const meta = await fetch(`http://127.0.0.1:${PORT}/api/meta`, { headers: { cookie } });
  if (!meta.ok) fail(`signed in, but /api/meta answered ${meta.status}`);
  await waitFor(async () => out.includes('/api/meta'), 'the request showing in the console', 5000);

  // A second Start finds the first one running and says so.
  const second = start();
  let said = '';
  second.stdout.on('data', (d) => (said += d));
  await new Promise((r) => second.on('exit', r));
  if (!said.includes('already running')) fail(`a second Start didn't see the first:\n${said}`);
  say('Second Start: saw the CRM already running');
} finally {
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {
    // Already stopped.
  }
  await new Promise((r) => { server.once('exit', r); setTimeout(r, 10_000); });
  fs.rmSync(tmp, { recursive: true, force: true });
}
say('The LanceroCRM folder works.');
