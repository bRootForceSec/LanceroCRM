import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlreadyRunningError, runningPort, startServer } from './server.js';
import { loadConfig } from './config.js';
import { writeLaunchCode } from './core/launchCode.js';
import { UPDATE_PUBLIC_KEY } from './core/updateKey.js';
import { consoleLog } from './consoleLog.js';
import { scheduleBackups, type BackupScheduler } from './backupSchedule.js';
import { createBackup, restoreBackup } from './backup.js';
import { readBuildInfo } from './updates.js';
import { bringOverOldData } from './folderImport.js';
import { FolderUpdater, RESTART_CODE, afterStart, beforeStart, folderRootFrom, type StartNote } from './folderUpdates.js';

// `npm start`, the Linux background service, and the LanceroCRM folder's Start files (MPCRM_FOLDER=1).
//  - Service and npm start: run the CRM and print the private link.
//  - Folder: the console window is the CRM's live log, the browser opens on it signed in (a one-time code, not the
//    token), backups run at night, it updates itself from the Releases page (folderUpdates.ts), and a second Start
//    just opens the browser on the copy already running.

const here = path.dirname(fileURLToPath(import.meta.url));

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
  const build = readBuildInfo(path.resolve(here, '../build-info.json'));
  const say = (m: string) => process.stdout.write(`${m}\n`);
  // Updates need the folder's layout (Program/app/dist/server) and a release's version number.
  const root = folderRootFrom(here);
  const paths = root && build.version ? { root, dataDir: config.dataDir } : null;
  let started: StartNote = 'none';
  let s: Awaited<ReturnType<typeof startServer>> | null = null;
  let backups: BackupScheduler | null = null;
  /** Settings → App, "Stop the CRM": set once the CRM is up. */
  let quit: (() => void) | null = null;
  const updater = paths
    ? new FolderUpdater({
        ...paths,
        currentVersion: build.version!,
        publicKey: UPDATE_PUBLIC_KEY,
        log: (m) => (s ? s.app.log.info(m) : say(m)),
        backup: async () => {
          if (!s) throw new Error('the CRM is not running');
          return (await createBackup(s.db, s.config)).file;
        },
        // Quitting with RESTART_CODE has the Start file put the new version in and start it.
        restart: async () => {
          backups?.stop();
          await s?.stop();
          process.exit(RESTART_CODE);
        },
      })
    : null;
  // Moving from the desktop app or the Linux service: their data comes over on the folder's first start.
  try {
    const moved = await bringOverOldData(config.dataDir);
    if (moved.kind === 'old_running') {
      say(
        [
          '',
          `Your CRM data is in ${moved.from}, and the old CRM is still running from it.`,
          'Close the old CRM first (Linux service: systemctl --user disable --now mpcrm), then start this again.',
          'Your data comes over to this folder then.',
          '',
        ].join('\n'),
      );
      return;
    }
    if (moved.kind === 'copied') say(`Brought your data over from ${moved.from} (${moved.leads} leads). That folder was left as it was.`);
  } catch (e) {
    say(`Couldn't bring your data over from the old CRM: ${(e as Error).message}`);
  }
  const log = consoleLog(path.join(config.dataDir, 'logs'));
  try {
    // Only this window's CRM can have just been rolled back; another copy running means this start goes no further.
    if (paths) {
      try {
        started = beforeStart(paths, build.version!, (f) => restoreBackup(config, f), say);
      } catch (e) {
        say(`Couldn't finish what the last update left: ${(e as Error).message}`);
      }
    }
    s = await startServer({ portFallback: true, logStream: log, runtime: updater ? 'folder' : undefined, updater: updater ?? undefined, quit: () => quit?.() });
  } catch (e) {
    if (e instanceof AlreadyRunningError) {
      const port = runningPort(config.dataDir);
      const opened = !!port && config.openBrowser;
      if (opened) openSignedIn(config.dataDir, port);
      say(
        [
          '',
          `LanceroCRM is already running in another window${opened ? ', so your browser was opened on it' : ''}.`,
          "Can't find that window? Settings → App → Stop the CRM stops it; then start it again from here.",
          '',
        ].join('\n'),
      );
      return;
    }
    throw e;
  }
  const server = s;
  if (paths) afterStart(paths, build.version!, started);
  backups = scheduleBackups(server.db, server.config, (m) => server.app.log.info(m));
  updater?.start();
  let stoppingNow = false;
  const shutdown = async () => {
    // Closing the window and Stop in Settings can come together.
    if (stoppingNow) return;
    stoppingNow = true;
    say('\nStopping LanceroCRM...');
    updater?.stop();
    backups?.stop();
    await server.stop();
    process.exit(0);
  };
  quit = () => void shutdown();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  const version = build.version ? ` (version ${build.version})` : '';
  say(
    [
      '',
      `  LanceroCRM is running${version}.`,
      `  Open it:      http://127.0.0.1:${server.config.port}  (this window opens your browser for you)`,
      `  Your data:    ${server.config.dataDir}`,
      `  Backups:      ${server.config.backupDir}  (every night at 11:30 PM)`,
      '',
      '  Keep this window open while you use the CRM. Close it, or press Ctrl+C, to stop the CRM.',
      '  What the CRM does shows below as it happens.',
      '',
    ].join('\n'),
  );
  if (started === 'updated') say(`  Updated to version ${build.version}.\n`);
  if (!server.webBuilt) say('Note: the UI is not built yet. Run "npm run build" first.');
  // After an update or going back, the page that asked for it is still open and reloads by itself.
  if (server.config.openBrowser && started === 'none') openSignedIn(server.config.dataDir, server.config.port);
}

async function main() {
  if (loadConfig().folder) return runFolder();
  const s = await startServer();
  // Docker has no systemd timer or desktop app to make the nightly backup, so the server makes it.
  const backups = s.config.nightlyBackup ? scheduleBackups(s.db, s.config, (m) => s.app.log.info(m)) : null;
  const shutdown = async () => {
    backups?.stop();
    await s.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // Printed to the terminal only (not to the log stream), so the token is not written to log files.
  process.stdout.write(`\nLanceroCRM is running.\nOpen: ${s.url}\nData: ${s.config.dataDir}\n\n`);
  if (!s.webBuilt) process.stdout.write('Note: the UI is not built yet. Run "npm run build" first.\n');
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
