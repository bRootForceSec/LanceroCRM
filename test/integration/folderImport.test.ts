import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../../src/server/db/connection.js';
import { addTypedLead } from '../../src/server/domain/leads.js';
import { IMPORTED_NOTE, bringOverOldData } from '../../src/server/folderImport.js';

/** An old install's data folder with `leads` leads (left open, as if it had just stopped), and a new folder's Data. */
function setup(leads = 2) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mpcrm-move-'));
  const old = path.join(root, 'old');
  const db = openDatabase(path.join(old, 'crm.sqlite'));
  for (let i = 0; i < leads; i++) addTypedLead(db, `317-555-01${10 + i}`);
  db.close();
  fs.writeFileSync(path.join(old, 'secrets.json'), '{"twilio":"x"}');
  fs.mkdirSync(path.join(old, 'imports'));
  fs.writeFileSync(path.join(old, 'imports', 'leads.pdf'), 'pdf');
  return { old, data: path.join(root, 'LanceroCRM', 'Data') };
}
const leadsIn = (file: string) => {
  const db = openDatabase(file);
  try {
    return (db.prepare('SELECT count(*) AS n FROM lead').get() as { n: number }).n;
  } finally {
    db.close();
  }
};

describe('bringing an older install\'s data into the folder', () => {
  it('copies the database, keys and imported files once, and leaves the old folder as it was', async () => {
    const t = setup();
    expect(await bringOverOldData(t.data, t.old)).toEqual({ kind: 'copied', from: t.old, leads: 2 });
    expect(leadsIn(path.join(t.data, 'crm.sqlite'))).toBe(2);
    expect(fs.readFileSync(path.join(t.data, 'secrets.json'), 'utf8')).toContain('twilio');
    expect(fs.existsSync(path.join(t.data, 'imports', 'leads.pdf'))).toBe(true);
    expect(fs.existsSync(path.join(t.data, IMPORTED_NOTE))).toBe(true);
    expect(leadsIn(path.join(t.old, 'crm.sqlite'))).toBe(2);
    expect(fs.readFileSync(path.join(t.old, 'MOVED TO LANCEROCRM.txt'), 'utf8')).toContain(t.data);
    // Only once.
    expect(await bringOverOldData(t.data, t.old)).toEqual({ kind: 'none' });
  });

  it('replaces an empty folder database, keeping it aside', async () => {
    const t = setup();
    openDatabase(path.join(t.data, 'crm.sqlite')).close();
    expect((await bringOverOldData(t.data, t.old)).kind).toBe('copied');
    expect(fs.readdirSync(t.data).some((f) => f.startsWith('crm.sqlite.empty-'))).toBe(true);
  });

  it('never touches a folder that has leads of its own', async () => {
    const t = setup();
    const db = openDatabase(path.join(t.data, 'crm.sqlite'));
    addTypedLead(db, '317-555-0199');
    db.close();
    expect(await bringOverOldData(t.data, t.old)).toEqual({ kind: 'none' });
    expect(leadsIn(path.join(t.data, 'crm.sqlite'))).toBe(1);
  });

  it('waits while the old CRM is still running', async () => {
    const t = setup();
    fs.writeFileSync(path.join(t.old, 'server.pid'), String(process.ppid));
    expect(await bringOverOldData(t.data, t.old)).toEqual({ kind: 'old_running', from: t.old });
    expect(fs.existsSync(path.join(t.data, 'crm.sqlite'))).toBe(false);
  });

  it('does nothing when there is no old install, or it has no leads', async () => {
    const t = setup(0);
    expect(await bringOverOldData(t.data, t.old)).toEqual({ kind: 'none' });
    expect(await bringOverOldData(t.data, path.join(t.old, 'nowhere'))).toEqual({ kind: 'none' });
  });
});
