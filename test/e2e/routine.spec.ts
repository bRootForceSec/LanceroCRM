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

test('Settings in sections with a menu, Backups and Export side by side; no Today, Automation or Export pages', async ({ page }) => {
  await page.goto(launchUrl);
  const nav = (name: string) => page.locator('.topbar nav').getByRole('button', { name, exact: true }).click();
  await nav('Settings');
  const menu = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(menu.getByRole('button')).toHaveText(['Calling', 'Leads', 'Imports', 'Backups and export', 'App']);
  await expect(page.locator('.topbar nav').getByRole('button')).toHaveText(['Calling', 'Analytics', 'Leads', 'Call history', 'Numbers', 'Settings']);
  // The cards above load on their own and can grow after the jump on a slow computer, so jump again until it's there.
  await expect(async () => {
    await menu.getByRole('button', { name: 'Imports settings' }).click();
    await expect(page.getByRole('region', { name: 'Imports' })).toBeInViewport({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  // Pruned: no Unitrust extension, products and comp, Google Calendar, lead page checker or setup file.
  await expect(page.locator('#google-calendar, #products, #setup-file')).toHaveCount(0);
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
