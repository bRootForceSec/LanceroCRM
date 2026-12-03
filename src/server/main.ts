import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyRunningError, runningPort, startServer } from './server.js';
import { loadConfig } from './config.js';
import { writeLaunchCode } from './core/launchCode.js';
import { consoleLog } from './consoleLog.js';
import { scheduleBackups } from './backupSchedule.js';
import { readBuildInfo } from './updates.js';

// `npm start`, the Linux background service, and the LanceroCRM folder's Start files (MPCRM_FOLDER=1).
//  - Service and npm start: run the CRM and print the private link.
//  - Folder: the console window is the CRM's live log, the browser opens on it signed in (a one-time code, not the
//    token), backups run at night, and a second Start just opens the browser on the copy already running.

/** Opens a link in the computer's own browser. Says so in the console when it can't. */
function openInBrowser(url: string) {
  const [cmd, args] =
    process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  const tell = () => process.stdout.write(`Couldn't open your browser. Open this link in it (it works once, for 2 minutes):\n  ${url}\n`);
  try {
    const child = spawn(cmd, args as string[], { detached: true, stdio: 'ignore' });
    child.on('error', tell);
    child.unref();
  } catch {
    tell();
  }
}

/** Opens the browser on the CRM at `port`, signed in with a fresh one-time code. */
function openSignedIn(dataDir: string, port: number) {
  openInBrowser(`http://127.0.0.1:${port}/?c=${writeLaunchCode(dataDir)}`);
}

async function runFolder() {
  const config = loadConfig();
  const log = consoleLog(path.join(config.dataDir, 'logs'));
  let s: Awaited<ReturnType<typeof startServer>>;
  try {
    s = await startServer({ portFallback: true, logStream: log });
  } catch (e) {
    if (e instanceof AlreadyRunningError) {
      const port = runningPort(config.dataDir);
      const opened = !!port && config.openBrowser;
      if (opened) openSignedIn(config.dataDir, port);
      process.stdout.write(`\nLanceroCRM is already running in another window${opened ? ', so your browser was opened on it' : ''}.\nYou can close this window.\n\n`);
      return;
    }
    throw e;
  }
  const backups = scheduleBackups(s.db, s.config, (m) => s.app.log.info(m));
  const shutdown = async () => {
    process.stdout.write('\nStopping LanceroCRM...\n');
    backups.stop();
    await s.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  const build = readBuildInfo(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../build-info.json'));
  const version = build.version ? ` (version ${build.version})` : '';
  process.stdout.write(
    [
      '',
      `  LanceroCRM is running${version}.`,
      `  Open it:      http://127.0.0.1:${s.config.port}  (this window opens your browser for you)`,
      `  Your data:    ${s.config.dataDir}`,
      `  Backups:      ${s.config.backupDir}  (every night at 11:30 PM)`,
      '',
      '  Keep this window open while you use the CRM. Close it, or press Ctrl+C, to stop the CRM.',
      '  What the CRM does shows below as it happens.',
      '',
      '',
    ].join('\n'),
  );
  if (!s.webBuilt) process.stdout.write('Note: the UI is not built yet. Run "npm run build" first.\n');
  if (s.config.openBrowser) openSignedIn(s.config.dataDir, s.config.port);
}

async function main() {
  if (loadConfig().folder) return runFolder();
  const s = await startServer();
  const shutdown = async () => {
    await s.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Printed to the terminal only (not to the log stream), so the token is not written to log files.
  process.stdout.write(`\nMortgage Protection CRM is running.\nOpen: ${s.url}\nData: ${s.config.dataDir}\n\n`);
  if (!s.webBuilt) process.stdout.write('Note: the UI is not built yet. Run "npm run build" first.\n');
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
