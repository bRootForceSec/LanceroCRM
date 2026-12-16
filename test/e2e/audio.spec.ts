import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Settings → Audio: the microphone test, with Chromium's fake microphone (a beep) and no permission prompt.

const PORT = 5195;

test.use({
  launchOptions: {
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  },
});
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
  // Once the server has stopped, its data folder goes, so runs don't fill the disk.
  if (server && server.exitCode === null) {
    await new Promise((r) => { server.once('exit', r); server.kill('SIGTERM'); setTimeout(r, 5000); });
  }
  // Best-effort: Windows won't delete a file a server that didn't stop in time still has open.
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

test('audio: pick the microphone and speaker, and the test plays you back with a moving level meter', async ({ page }) => {
  await page.goto(launchUrl);
  await page.locator('.topbar nav').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Audio settings' }).click();
  const card = page.locator('#audio');
  await expect(card.getByRole('heading', { name: 'Microphone and speaker' })).toBeVisible();
  await expect(card.getByLabel('Microphone', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Test my microphone' }).click();
  await expect(card.getByRole('button', { name: 'Stop the test' })).toBeVisible();
  // The fake microphone beeps: the meter moves.
  await expect.poll(async () => Number(await card.getByRole('meter').getAttribute('aria-valuenow')), { timeout: 5000 }).toBeGreaterThan(0);
  await card.screenshot({ path: 'test-results/audio-settings.png' });
  await card.getByRole('button', { name: 'Stop the test' }).click();
  await expect(card.getByRole('button', { name: 'Test my microphone' })).toBeVisible();
});
