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
  await expect(menu.getByRole('button')).toHaveText(['Calling', 'Leads', 'Imports', 'Backups and export', 'Audio', 'App']);
  await expect(page.locator('.topbar nav').getByRole('button')).toHaveText(['Calling', 'Analytics', 'Leads', 'Call history', 'Numbers', 'Settings']);
  // The cards above load on their own and can grow after the jump on a slow computer, so jump again until it's there.
  await expect(async () => {
    await menu.getByRole('button', { name: 'Imports settings' }).click();
    await expect(page.getByRole('region', { name: 'Imports' })).toBeInViewport({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  // Pruned: no Unitrust extension, products and comp, Google Calendar, lead page checker or setup file.
  await expect(page.locator('#google-calendar, #products, #setup-file')).toHaveCount(0);
  await expect(page.locator('#counties')).toHaveCount(0);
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

test('streak: needs a dial goal, then a square per day; tiers in Settings; a day clicked becomes a day off', async ({ page }) => {
  await page.goto(launchUrl);
  await page.locator('.topbar nav').getByRole('button', { name: 'Analytics', exact: true }).click();
  await page.getByRole('tab', { name: 'Streak' }).click();
  await expect(page.getByText('Set your daily dial goal')).toBeVisible();
  await page.getByRole('button', { name: 'Set your goals' }).click();
  const dials = page.locator('.settings-grid span.row', { hasText: 'Dials' }).first().locator('input');
  await dials.fill('100');
  await dials.blur();
  // Tiers: bronze to platinum minimums; the top bar shows the next one to reach.
  const tiers = page.getByRole('table', { name: 'Streak tiers' });
  const pickupsBronze = tiers.getByRole('row', { name: /Pickups/ }).locator('input').first();
  await pickupsBronze.fill('10');
  await pickupsBronze.blur();
  // Working toward bronze: a bronze bar beside Pickups, empty for now, and the words on hover.
  const pickups = page.locator('.topbar .stats .stat', { hasText: 'Pickups' });
  await expect(pickups.locator('.tier-meter.g-1')).toBeVisible();
  await expect(pickups).toHaveAttribute('title', /10 more for Bronze/);
  await page.locator('.topbar .stats').screenshot({ path: 'test-results/tier-meter.png' });
  await tiers.screenshot({ path: 'test-results/streak-tiers.png' });
  // A silver lower than bronze is refused; the message also waits in the notifications bell, in full.
  const pickupsSilver = tiers.getByRole('row', { name: /Pickups/ }).locator('input').nth(1);
  await pickupsSilver.fill('5');
  await pickupsSilver.blur();
  await expect(page.locator('.toast.error')).toContainText('higher number');
  const bell = page.getByRole('button', { name: /^Notifications \(1 new\)/ });
  await bell.click();
  await expect(page.getByRole('dialog', { name: 'Notifications' })).toContainText('each tier needs a higher number than the one before');
  await page.getByRole('dialog', { name: 'Notifications' }).screenshot({ path: 'test-results/notifications.png' });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Notifications', exact: true })).toBeVisible();
  await expect(page.locator('.streak-badge')).toContainText('0');
  await page.locator('.streak-badge').click();
  const today = page.locator('.streak-day.today');
  await expect(today).toHaveClass(/g-later/);
  expect(await page.locator('.streak-grid .streak-day').count()).toBeGreaterThan(150);
  // Hovering a day shows its dials against the goal, and the tier each number reached.
  await today.hover();
  const tip = page.getByRole('tooltip');
  await expect(tip).toContainText('0/100Dials');
  await expect(tip).toContainText('0Pickups');
  await today.click();
  await expect(today).toHaveClass(/g-off/);
  await page.locator('.streak-card').screenshot({ path: 'test-results/streak.png' });
  await today.click();
  await expect(today).toHaveClass(/g-later/);
});
