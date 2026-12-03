import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatLogLine } from '../../src/server/consoleLog.js';
import { LAUNCH_CODE_MS, takeLaunchCode, writeLaunchCode } from '../../src/server/core/launchCode.js';
import { folderBackupDir, loadConfig } from '../../src/server/config.js';

const line = (o: object) => JSON.stringify({ level: 30, time: Date.parse('2026-12-03T15:04:05'), ...o });

describe('the folder console', () => {
  it('shows each API request once, as method, path, status and time', () => {
    const requests = new Map();
    expect(formatLogLine(line({ reqId: 'req-1', msg: 'incoming request', req: { method: 'POST', url: '/api/leads/1/calls' } }), false, requests)).toBeNull();
    const done = formatLogLine(line({ reqId: 'req-1', msg: 'request completed', res: { statusCode: 200 }, responseTime: 12.4 }), false, requests);
    expect(done).toBe('15:04:05  200  POST   /api/leads/1/calls  12 ms');
    expect(requests.size).toBe(0);
  });

  it('leaves out pages and files the browser loads, unless they failed', () => {
    const requests = new Map();
    formatLogLine(line({ reqId: 2, msg: 'incoming request', req: { method: 'GET', url: '/assets/index.js' } }), false, requests);
    expect(formatLogLine(line({ reqId: 2, msg: 'request completed', res: { statusCode: 200 }, responseTime: 1 }), false, requests)).toBeNull();
    formatLogLine(line({ reqId: 3, msg: 'incoming request', req: { method: 'GET', url: '/missing' } }), false, requests);
    expect(formatLogLine(line({ reqId: 3, msg: 'request completed', res: { statusCode: 404 }, responseTime: 1 }), false, requests)).toContain('404');
  });

  it('marks warnings and errors, and colors only when asked', () => {
    expect(formatLogLine(line({ level: 40, msg: 'rules after a change failed', err: { message: 'no such list' } }))).toBe('15:04:05  WARN   rules after a change failed: no such list');
    expect(formatLogLine(line({ level: 50, msg: 'request failed', err: { message: 'boom' } }))).toBe('15:04:05  ERROR  request failed: boom');
    expect(formatLogLine(line({ level: 50, msg: 'x' }), true)).toContain('\x1b[31m');
    expect(formatLogLine('not json')).toBe('not json');
  });
});

describe('the Start file\'s one-time code', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mpcrm-code-'));

  it('works once', () => {
    const d = dir();
    const code = writeLaunchCode(d);
    expect(takeLaunchCode(d, 'wrong')).toBe(false);
    expect(takeLaunchCode(d, code)).toBe(true);
    expect(takeLaunchCode(d, code)).toBe(false);
    fs.rmSync(d, { recursive: true });
  });

  it('runs out after a couple of minutes', () => {
    const d = dir();
    const code = writeLaunchCode(d);
    expect(takeLaunchCode(d, code, Date.now() + LAUNCH_CODE_MS + 1000)).toBe(false);
    expect(takeLaunchCode(d, code)).toBe(false); // and it's gone
    fs.rmSync(d, { recursive: true });
  });
});

describe('started from the folder', () => {
  it('opens the browser and keeps backups outside the folder, unless told otherwise', () => {
    const c = loadConfig({ MPCRM_DATA_DIR: '/tmp/LanceroCRM/Data', MPCRM_FOLDER: '1' });
    expect(c.folder).toBe(true);
    expect(c.openBrowser).toBe(true);
    expect(c.backupDir).toBe(folderBackupDir());
    expect(loadConfig({ MPCRM_DATA_DIR: '/tmp/x', MPCRM_FOLDER: '1', MPCRM_OPEN_BROWSER: '0' }).openBrowser).toBe(false);
    expect(loadConfig({ MPCRM_DATA_DIR: '/tmp/x', MPCRM_FOLDER: '1', MPCRM_BACKUP_DIR: '/tmp/b' }).backupDir).toBe(path.resolve('/tmp/b'));
    const plain = loadConfig({ MPCRM_DATA_DIR: '/tmp/x' });
    expect(plain.folder).toBe(false);
    expect(plain.openBrowser).toBe(false);
    expect(plain.backupDir).toBe(path.join(path.resolve('/tmp/x'), 'backups'));
  });
});
