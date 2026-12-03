import { test, expect } from '@playwright/test';
import { openAllHours } from './callingHours';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Working the day: rules that fill the call list when it runs out, tags, your fields, smart lists and rules.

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
  await openAllHours(launchUrl);
});

test.afterAll(async () => {
  // Once the server has stopped, its data folder goes, so runs don't fill the disk.
  if (server && server.exitCode === null) {
    await new Promise((r) => { server.once('exit', r); server.kill('SIGTERM'); setTimeout(r, 5000); });
  }
  // Best-effort: Windows won't delete a file a server that didn't stop in time still has open.
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

test('Google Calendar in Settings: the steps, saving your key, then Connect', async ({ page }) => {
  await page.goto(launchUrl);
  await page.locator('.topbar nav').getByRole('button', { name: 'Settings', exact: true }).click();
  const card = page.locator('#google-calendar');
  await expect(card.getByText('Step 1: make your Google key')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Connect Google' })).toBeDisabled();
  await card.getByLabel('Google Client ID').fill('not a key');
  await card.getByLabel('Google Client secret').fill('GOCSPX-0123456789');
  await card.getByRole('button', { name: 'Save key' }).click();
  await expect(page.getByText('that Client ID should end in .apps.googleusercontent.com')).toBeVisible();
  await card.getByLabel('Google Client ID').fill('1234-abc.apps.googleusercontent.com');
  await card.getByRole('button', { name: 'Save key' }).click();
  await expect(card.getByText('Key saved.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Connect Google' })).toBeEnabled();
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/google-calendar-settings.png' });
});

test('Settings in sections with a menu, Backups and Export side by side; no Today, Automation or Export pages', async ({ page }) => {
  await page.goto(launchUrl);
  const nav = (name: string) => page.locator('.topbar nav').getByRole('button', { name, exact: true }).click();
  await nav('Settings');
  const menu = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(menu.getByRole('button')).toHaveText(['Calling', 'Leads', 'Unitrust and Google', 'Imports', 'Backups and export', 'App']);
  await expect(page.locator('.topbar nav').getByRole('button')).toHaveText(['Calling', 'Analytics', 'Leads', 'Call history', 'Import', 'Numbers', 'Settings']);
  // The cards above load on their own and can grow after the jump on a slow computer, so jump again until it's there.
  await expect(async () => {
    await menu.getByRole('button', { name: 'Unitrust and Google settings' }).click();
    await expect(page.getByRole('region', { name: 'Unitrust and Google' }).locator('#google-calendar')).toBeInViewport({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByRole('region', { name: 'Leads' }).locator('#counties')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/settings-sections.png' });
  // Backups and Export share a section, next to each other on a wide window.
  const backups = page.getByRole('region', { name: 'Backups and export' });
  await backups.scrollIntoViewIfNeeded();
  await expect(backups.locator('#backups')).toHaveCount(1);
  await expect(backups.locator('#export').getByRole('link', { name: /Everything/ })).toBeVisible();
  const [b, x] = [await backups.locator('#backups').boundingBox(), await backups.locator('#export').boundingBox()];
  expect(Math.abs(b!.y - x!.y)).toBeLessThan(2);
  await page.screenshot({ path: 'test-results/settings-backups-export.png' });

});

test('your setup: save it as a file from Settings → Backups and load it back', async ({ page }) => {
  await page.goto(launchUrl);
  await page.locator('.topbar nav').getByRole('button', { name: 'Settings', exact: true }).click();
  const card = page.locator('#setup-file');
  await card.scrollIntoViewIfNeeded();
  const download = page.waitForEvent('download');
  await card.getByRole('link', { name: 'Save my setup' }).click();
  const file = await (await download).path();
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ kind: 'mpcrm-setup', version: 1 });
  page.once('dialog', (d) => void d.accept());
  await card.getByLabel('Load a setup file').setInputFiles({ name: 'mpcrm-setup.json', mimeType: 'application/json', buffer: fs.readFileSync(file) });
  await expect(page.getByText(/^Setup loaded: 0 new tags, 0 new fields$/)).toBeVisible();
});
