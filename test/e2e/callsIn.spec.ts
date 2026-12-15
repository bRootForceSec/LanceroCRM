import { test, expect } from '@playwright/test';
import Database from 'better-sqlite3';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Calls to your numbers: a missed call and a voicemail (as Twilio would have told the CRM) wait behind "missed" in the
// call bar, play there, open the lead on the Calling screen, and show on the lead's calls and on Call history.

const PORT = 5198;
let server: ChildProcess;
let launchUrl = '';
let dataDir = '';

test.beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpcrm-e2e-'));
  server = spawn('node', ['dist/server/main.js'], { env: { ...process.env, MPCRM_DATA_DIR: dataDir, MPCRM_PORT: String(PORT) } });
  launchUrl = await new Promise<string>((resolve, reject) => {
    let out = '';
    server.stdout!.on('data', (d) => {
      out += d;
      const m = out.match(/Open: (http\S+)/);
      if (m) resolve(m[1]!);
    });
    server.on('exit', (c) => reject(new Error(`server exited ${c}: ${out}`)));
    setTimeout(() => reject(new Error(`server did not start: ${out}`)), 15_000);
  });
});

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    await new Promise((r) => { server.once('exit', r); server.kill('SIGTERM'); setTimeout(r, 5000); });
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

test('missed calls and voicemails: in the call bar, on the lead, on Call history', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await page.goto(launchUrl);
  await page.locator('.topbar nav').getByRole('button', { name: 'Leads', exact: true }).click();
  await page.getByRole('button', { name: 'Import leads' }).click();
  const file = path.join(dataDir, 'leads.csv');
  fs.copyFileSync('test/fixtures/sample-leads.csv', file);
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles(file);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Check them now' }).click();
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.getByRole('button', { name: 'Import 4 leads' }).click();
  await expect(page.getByText('Import finished')).toBeVisible();
  await page.locator('.topbar nav').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByText('Call from this computer').click();
  await expect(page.getByLabel('Voicemail greeting')).toHaveValue(/leave your name and number/);

  const db = new Database(path.join(dataDir, 'crm.sqlite'));
  const lead = db.prepare("SELECT id, phone_e164, first_name FROM lead l WHERE phone_e164 IS NOT NULL AND (SELECT count(*) FROM lead_number n WHERE n.e164 = l.phone_e164) = 1 ORDER BY id LIMIT 1").get() as { id: string; phone_e164: string; first_name: string };
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString();
  const add = db.prepare(`INSERT INTO call_in (id, provider_call_id, from_e164, to_e164, started_at, ended_at, result, recording_id, voicemail_seconds, transcript, found_at)
                          VALUES (?, ?, ?, '+16145550199', ?, ?, ?, ?, ?, ?, ?)`);
  add.run('ci1', `CA${'1'.repeat(32)}`, lead.phone_e164, at(30), at(29), 'voicemail', `RE${'1'.repeat(32)}`, 18, 'Hi, returning your call about the mortgage letter.', at(28));
  add.run('ci2', `CA${'2'.repeat(32)}`, '+13175550123', at(10), at(10), 'missed', null, null, null, at(9));
  db.close();

  await page.reload();
  await page.locator('.topbar nav').getByRole('button', { name: 'Calling', exact: true }).click();
  const bar = page.getByRole('region', { name: 'Phone' });
  const missed = bar.getByRole('button', { name: '2 missed · 1 voicemail' });
  await expect(missed).toBeVisible();
  await missed.click();
  const panel = page.getByLabel('Missed calls');
  await expect(panel).toContainText('Missed call · voicemail');
  await expect(panel).toContainText('returning your call about the mortgage letter');
  await expect(panel).toContainText('no lead has this number');
  await expect(panel.locator('audio')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/missed-calls.png' });

  await panel.getByRole('button', { name: 'Open lead' }).click();
  await expect(page.locator('.lead-name')).toContainText(lead.first_name);
  await expect(page.locator('.history .call-in')).toContainText('Called you · missed · voicemail');
  await expect(bar.getByRole('button', { name: '1 missed' })).toBeVisible();
  await page.screenshot({ path: 'test-results/lead-voicemail.png' });

  await page.locator('.topbar nav').getByRole('button', { name: 'Call history', exact: true }).click();
  // Calls to you are in the same list as your calls, marked inbound, from their number to yours.
  await expect(page.locator('tr.call-in-row')).toHaveCount(2);
  await expect(page.locator('tr.call-in-row').first()).toContainText('inbound');
  await expect(page.getByText('2 inbound')).toBeVisible();
  await page.screenshot({ path: 'test-results/calls-to-you.png', fullPage: true });
});
