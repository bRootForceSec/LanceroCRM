// npm run try: see a change the moment you save it, on a copy of your real data.
//
// Copies your CRM's database (and its access key, so the browser you already use is signed in) into a scratch
// folder, then runs the server there with reload on 5171 and the UI with live reload on http://127.0.0.1:5173.
// Your real CRM on 5170 keeps running and is never touched. Secrets (Twilio, Google, AI keys) are not copied, so
// the copy can't place calls, sync your calendar or spend on an API key: the fake phone stands in.
//
//   npm run try                 reuse the copy from last time (or make one)
//   npm run try -- --fresh      copy your data again
//   npm run try -- --from DIR   copy from DIR (e.g. the folder's Data) instead of the usual data folder
//
// MPCRM_TRY_DIR moves the scratch folder (default: lancero-try in the system's temp folder).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { defaultDataDir } from '../src/server/config.ts';

const args = process.argv.slice(2);
const fromAt = args.indexOf('--from');
const from = path.resolve(fromAt >= 0 && args[fromAt + 1] ? args[fromAt + 1] : process.env.MPCRM_DATA_DIR || defaultDataDir());
const dir = path.resolve(process.env.MPCRM_TRY_DIR || path.join(os.tmpdir(), 'lancero-try'));
const port = '5171';
const say = (m) => process.stdout.write(`[try] ${m}\n`);

const db = path.join(dir, 'crm.sqlite');
if (args.includes('--fresh') || !fs.existsSync(db)) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = path.join(from, 'crm.sqlite');
  if (fs.existsSync(real)) {
    // SQLite's own backup: a consistent copy even while the real CRM is running.
    const src = new Database(real, { readonly: true, fileMustExist: true });
    await src.backup(db);
    src.close();
    say(`Copied your data from ${from}`);
  } else {
    say(`No data at ${from}, so this starts empty (use --from to point at your data).`);
  }
  const token = path.join(from, 'access-token');
  if (fs.existsSync(token)) fs.copyFileSync(token, path.join(dir, 'access-token'));
} else {
  say(`Using the copy in ${dir} (--fresh copies your data again)`);
}
// The lead PDFs (the right side of the Calling screen) are files beside the database: copy them too, so the copy shows them.
const imports = path.join(dir, 'imports');
if (!fs.existsSync(imports) && fs.existsSync(path.join(from, 'imports'))) {
  fs.cpSync(path.join(from, 'imports'), imports, { recursive: true });
  say('Copied your lead PDFs');
}

const env = { ...process.env, MPCRM_DATA_DIR: dir, MPCRM_BACKUP_DIR: path.join(dir, 'backups'), MPCRM_PORT: port };
const token = fs.existsSync(path.join(dir, 'access-token')) ? fs.readFileSync(path.join(dir, 'access-token'), 'utf8').trim() : '';
const run = (cmd) => spawn(cmd, { env, stdio: 'inherit', shell: true });
const kids = [run('npx tsx watch src/server/main.ts'), run('npx vite')];
say(`Open http://127.0.0.1:5173/${token ? `?t=${token}` : ''} (keep the ?t= part private). Ctrl+C stops it.`);

const stop = () => {
  for (const k of kids) k.kill('SIGINT');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
