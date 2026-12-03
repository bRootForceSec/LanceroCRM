// Checks the LanceroCRM folder zip works: unzips it somewhere new, runs "Start (Linux).sh" as an agent would (no
// browser), and checks the CRM answers, signs in with the Start file's one-time code, made its Data folder, writes
// its log, and that a second Start sees the first. Then installs an update the way the CRM does (a ready
// Program-next, "Restart now"), and one that doesn't start, which the Start file must undo. Run on Linux after
// scripts/build-folder.mjs.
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
// LANCERO_IN_TERMINAL: run in this process even on a desktop, instead of opening a terminal window for it.
const env = { ...process.env, HOME: tmp, MPCRM_PORT: String(PORT), MPCRM_OPEN_BROWSER: '0', LANCERO_IN_TERMINAL: '1' };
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

  // An update: what FolderUpdater leaves once it has downloaded one (the network part is in the unit tests).
  const post = (p) => fetch(`http://127.0.0.1:${PORT}${p}`, { method: 'POST', headers: { cookie, origin: `http://127.0.0.1:${PORT}`, 'content-type': 'application/json' }, body: '{}' });
  const versionNow = async () => (await (await fetch(`http://127.0.0.1:${PORT}/healthz`)).json()).version;
  const stageUpdate = (to, broken) => {
    const next = path.join(folder, 'Program-next');
    fs.cpSync(path.join(folder, 'Program'), next, { recursive: true });
    for (const f of ['UPDATED', 'ROLLED_BACK']) fs.rmSync(path.join(next, f), { force: true });
    const info = path.join(next, 'app/dist/build-info.json');
    fs.writeFileSync(info, JSON.stringify({ ...JSON.parse(fs.readFileSync(info, 'utf8')), version: to }));
    if (broken) fs.writeFileSync(path.join(next, 'app/dist/server/main.js'), 'process.exit(3);\n');
    fs.writeFileSync(path.join(next, 'READY'), JSON.stringify({ commit: to, from: null, changes: ['A test change'], at: new Date().toISOString() }));
  };
  const status = async () => (await fetch(`http://127.0.0.1:${PORT}/api/update`, { headers: { cookie } })).json();

  stageUpdate('9999.0.0', false);
  const st = await status();
  if (st.runtime !== 'folder' || st.staged?.commit !== '9999.0.0') fail(`the CRM didn't see the ready update: ${JSON.stringify(st)}`);
  if ((await post('/api/update/apply')).status !== 202) fail('"Restart now" was refused');
  await waitFor(async () => (await versionNow()) === '9999.0.0', 'the update starting', 60_000);
  await waitFor(async () => !fs.existsSync(path.join(folder, 'Program/UPDATED')), 'the update marking itself as started', 10_000);
  if (!fs.existsSync(path.join(folder, 'Program-prev'))) fail('the version before the update wasn\'t kept');
  const applied = JSON.parse(fs.readFileSync(path.join(data, 'update/apply.json'), 'utf8'));
  if (!applied.ok || applied.to !== '9999.0.0') fail(`the update wasn't recorded: ${JSON.stringify(applied)}`);
  say('Update: installed by "Restart now", and the version before kept');

  // An update that can't start: the Start file goes back to the version before, which puts the backup back.
  stageUpdate('9999.0.1', true);
  if ((await post('/api/update/apply')).status !== 202) fail('"Restart now" was refused the second time');
  await waitFor(async () => fs.existsSync(path.join(folder, 'Program-failed')), 'the broken update being taken out', 60_000);
  await waitFor(async () => (await versionNow()) === '9999.0.0' && !fs.existsSync(path.join(folder, 'Program/ROLLED_BACK')), 'the version before coming back', 60_000);
  const back = JSON.parse(fs.readFileSync(path.join(data, 'update/apply.json'), 'utf8'));
  if (back.ok || !back.rolled_back || !/exactly as it was/.test(back.error)) fail(`going back wasn't recorded: ${JSON.stringify(back)}`);
  if (!(await fetch(`http://127.0.0.1:${PORT}/api/meta`, { headers: { cookie } })).ok) fail('signed out after going back');
  say('Broken update: the Start file went back to the version before, with the data as it was');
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
