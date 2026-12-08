import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { tempDb, sampleCsv } from '../helpers.js';
import { parseSpreadsheet } from '../../src/server/domain/spreadsheet.js';
import { suggestMapping } from '../../src/server/domain/mapping.js';
import { commitImport } from '../../src/server/domain/importer.js';
import { logManualCall } from '../../src/server/domain/calls.js';
import { createBackup, restoreBackup, contentChecksum, tableCounts, listBackups, setBackupFolder, backupFolder, applySavedBackupFolder, resolveBackupFolder } from '../../src/server/backup.js';
import { openDatabase } from '../../src/server/db/connection.js';

describe('backup and restore', () => {
  it('T14: a backup restores to identical contents, and the old database is kept aside', async () => {
    const { c, db } = tempDb();
    const parsed = await parseSpreadsheet(sampleCsv(), 'a.csv');
    commitImport(db, parsed, parsed.sheets[0]!, suggestMapping(parsed.sheets[0]!.headers), { name: 'b1' });
    const lead = (db.prepare('SELECT id FROM lead LIMIT 1').get() as any).id;
    logManualCall(db, { lead_id: lead, idempotency_key: 'k-12345678', outcome_code: 'no_answer' });
    const original = { counts: tableCounts(db), checksum: contentChecksum(db) };

    const b = await createBackup(db, c);
    // Windows has no Unix file modes; the file is private through the user's folder permissions there.
    if (process.platform !== 'win32') expect(fs.statSync(b.file).mode & 0o777).toBe(0o600);

    // Data changes after the backup are rolled back by the restore.
    logManualCall(db, { lead_id: lead, idempotency_key: 'k-87654321', outcome_code: 'no_answer' });
    db.close();

    const r = restoreBackup(c, b.file);
    expect(r.checksum).toBe(original.checksum);
    expect(r.previous_database_kept_at && fs.existsSync(r.previous_database_kept_at)).toBeTruthy();
    const restored = new Database(c.dbFile, { readonly: true });
    expect(tableCounts(restored)).toEqual(original.counts);
    expect(contentChecksum(restored)).toBe(original.checksum);
    restored.close();
    // The restored file opens normally through the app path (migrations are a no-op).
    openDatabase(c.dbFile).close();
  });

  it('keeps only the configured number of backups', async () => {
    const { c, db } = tempDb();
    for (let i = 0; i < 5; i++) await createBackup(db, c, new Date(Date.UTC(2026, 9, 1 + i)));
    expect(listBackups(c)).toHaveLength(c.backupKeep);
  });

  it('refuses to restore while the app is running', async () => {
    const { c, db } = tempDb();
    const b = await createBackup(db, c);
    fs.writeFileSync(`${c.dataDir}/server.pid`, String(process.pid));
    expect(() => restoreBackup(c, b.file)).toThrow(/stop it before restoring/);
  });

  it('T9 groundwork: committed data survives closing and reopening the database', async () => {
    const { c, db } = tempDb();
    const parsed = await parseSpreadsheet(sampleCsv(), 'a.csv');
    commitImport(db, parsed, parsed.sheets[0]!, suggestMapping(parsed.sheets[0]!.headers), { name: 'b1' });
    const lead = (db.prepare('SELECT id FROM lead LIMIT 1').get() as any).id;
    logManualCall(db, { lead_id: lead, idempotency_key: 'k-12345678', outcome_code: 'no_answer' });
    db.close();
    const again = openDatabase(c.dbFile);
    expect((again.prepare('SELECT COUNT(*) n FROM call').get() as any).n).toBe(1);
  });
});

describe('choosing where backups go', () => {
  it('saves a relative folder against the data folder, backs up there, and goes back to the default', async () => {
    const { c, db } = tempDb();
    const f = setBackupFolder(db, c, '  ../CRM Backups ');
    const want = path.resolve(c.dataDir, '../CRM Backups');
    expect(f).toMatchObject({ folder: want, saved: '../CRM Backups', default_folder: c.defaultBackupDir, relative_to: c.dataDir, set_outside: false });
    const b = await createBackup(db, c);
    expect(path.dirname(b.file)).toBe(want);
    expect(listBackups(c)).toEqual([b.file]);

    // Kept for the next start: the config starts on the default and the saved folder is put back.
    const fresh = { ...c, backupDir: c.defaultBackupDir };
    applySavedBackupFolder(db, fresh);
    expect(fresh.backupDir).toBe(want);

    expect(setBackupFolder(db, c, '')).toMatchObject({ folder: c.defaultBackupDir, saved: null });
    expect(c.backupDir).toBe(c.defaultBackupDir);
    fs.rmSync(want, { recursive: true, force: true });
  });

  it('takes a full path, and ~ for the home folder', () => {
    const { c, db } = tempDb();
    const full = fs.mkdtempSync(path.join(os.tmpdir(), 'mpcrm-backups-'));
    expect(setBackupFolder(db, c, full).folder).toBe(full);
    expect(backupFolder(db, c).saved).toBe(full);
    fs.rmSync(full, { recursive: true, force: true });
    // A home folder as the system gives it: on Windows it has a drive letter.
    const home = path.resolve('/home/me');
    expect(resolveBackupFolder('~/Dropbox/CRM', c, home)).toBe(path.join(home, 'Dropbox', 'CRM'));
    expect(resolveBackupFolder('~', c, home)).toBe(home);
  });

  it('in the LanceroCRM folder, a relative path starts from the folder, not Data', () => {
    const { c } = tempDb();
    const folder = { ...c, folder: true };
    expect(resolveBackupFolder('Backups', folder)).toBe(path.join(path.dirname(c.dataDir), 'Backups'));
  });

  it("refuses a folder it can't write to, and keeps the one it had", () => {
    const { c, db } = tempDb();
    const file = path.join(c.dataDir, 'not-a-folder');
    fs.writeFileSync(file, 'x');
    expect(() => setBackupFolder(db, c, path.join(file, 'inside'))).toThrow(/can't be saved in/);
    expect(c.backupDir).toBe(c.defaultBackupDir);
    expect(backupFolder(db, c).saved).toBeNull();
  });

  it('MPCRM_BACKUP_DIR wins over a saved folder and locks it', () => {
    const { c, db } = tempDb();
    setBackupFolder(db, c, 'elsewhere');
    const fromEnv = { ...c, backupDir: c.defaultBackupDir, backupDirFromEnv: true };
    applySavedBackupFolder(db, fromEnv);
    expect(fromEnv.backupDir).toBe(c.defaultBackupDir);
    expect(backupFolder(db, fromEnv)).toMatchObject({ set_outside: true, saved: null });
    expect(() => setBackupFolder(db, fromEnv, 'x')).toThrow(/MPCRM_BACKUP_DIR/);
  });
});
