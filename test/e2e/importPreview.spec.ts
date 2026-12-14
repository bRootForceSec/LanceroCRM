import { test, expect } from '@playwright/test';
import { openAllHours } from './callingHours';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Scanned lead pages saved as JPEG 2000 (or JBIG2) images used to show as a blank white page in the review window.

const PORT = 5196;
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

test('a scanned page saved as JPEG 2000 shows in the review window', async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpcrm-jpx-'));
  const file = path.join(dir, 'IN_574_1-1.pdf');
  fs.copyFileSync(path.resolve('test/fixtures/scan-jpeg2000.pdf'), file);
  const warnings: string[] = [];
  page.on('console', (m) => m.type() === 'warning' && warnings.push(m.text()));

  // The default lead type arrives late, as on a slow machine: a file picked before then must still import.
  await page.route('**/api/import-defaults', async (r) => {
    await new Promise((done) => setTimeout(done, 2000));
    await r.continue();
  });
  await page.goto(launchUrl);
  // No AI reader, so the scan waits for you to type it in. (A Claude Code found on the test machine could
  // otherwise take minutes on the page, or read it as clean and import it.)
  const off = await page.evaluate(async () => (await fetch('/api/settings/ai', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'off' }) })).status);
  expect(off).toBe(200);
  await page.locator('.topbar nav').getByRole('button', { name: 'Leads', exact: true }).click();
  await page.getByRole('button', { name: 'Import leads' }).click();
  await page.locator('input[type=file]:not([webkitdirectory])').first().setInputFiles(file);
  await page.getByRole('button', { name: 'Check it now' }).click({ timeout: 45_000 });

  const canvas = page.locator('canvas[aria-label="Page 1"]');
  await expect(canvas).toBeVisible();
  // The test page is black stripes on white: some of it must be dark once drawn.
  await expect
    .poll(() =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const d = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data;
        let dark = 0;
        // Dark and drawn (an empty canvas is transparent black).
        for (let i = 0; i < d.length; i += 4) if (d[i + 3]! > 200 && d[i]! < 128) dark++;
        return dark / (d.length / 4);
      }),
    )
    .toBeGreaterThan(0.1);
  expect(warnings.filter((w) => /decode image|wasmUrl/i.test(w))).toEqual([]);
});

test('screenshots picked together import as one file, one page (lead) each', async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpcrm-shots-'));
  await page.goto(launchUrl);
  const off = await page.evaluate(async () => (await fetch('/api/settings/ai', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'off' }) })).status);
  expect(off).toBe(200);
  // Two "screenshots": pictures of the app itself are as good as any.
  const shots = ['IMG_2.png', 'IMG_10.png'].map((n) => path.join(dir, n));
  for (const s of shots) await page.screenshot({ path: s });
  await page.locator('.topbar nav').getByRole('button', { name: 'Leads', exact: true }).click();
  await page.getByRole('button', { name: 'Import leads' }).click();
  await page.locator('input[type=file]:not([webkitdirectory])').first().setInputFiles(shots);
  await page.getByRole('button', { name: 'Check them now' }).click({ timeout: 45_000 });
  await expect(page.locator('canvas[aria-label="Page 1"]')).toBeVisible();
  const draft = await page.evaluate(async () => {
    const list = (await (await fetch('/api/drafts')).json()) as { id: string; file_name: string }[];
    const d = list.find((x) => x.file_name.startsWith('Screenshots '))!;
    return (await (await fetch(`/api/drafts/${d.id}`)).json()) as { file_name: string; progress: { total: number } };
  });
  expect(draft.file_name).toMatch(/^Screenshots \d{4}-\d{2}-\d{2}\.pdf$/);
  expect(draft.progress.total).toBe(2);
});

test('a lead you untick is not imported, and ticking it again puts it back', async ({ page }) => {
  await page.goto(launchUrl);
  await page.locator('.topbar nav').getByRole('button', { name: 'Leads', exact: true }).click();
  await page.getByRole('button', { name: 'Import leads' }).click();
  const file = path.join(dataDir, 'Upline leads.csv');
  fs.copyFileSync('test/fixtures/sample-leads.csv', file);
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles(file);
  await expect(page.getByText('Match the columns')).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('2 leads need a look')).toBeVisible();
  // Every lead starts ticked. The upline said to leave out Ann Lee, and the two with no phone (rows 5 and 6).
  await expect(page.getByLabel('Import Row 4')).toBeChecked();
  await page.getByLabel('Import Row 4').click();
  await expect(page.getByLabel('Import Row 4')).not.toBeChecked();
  await page.getByLabel('Import Row 5').click();
  await page.getByLabel('Import Row 6').click({ modifiers: ['Shift'] });
  await expect(page.getByLabel('Import Row 6')).not.toBeChecked();
  await expect(page.getByText('need a look')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Import 3 leads' })).toBeEnabled();
  await page.screenshot({ path: 'test-results/leave-out.png', fullPage: true });

  // Tick Ann Lee again.
  await page.getByLabel('Import Row 4').click();
  await expect(page.getByLabel('Import Row 4')).toBeChecked();
  await expect(page.getByRole('button', { name: 'Import 4 leads' })).toBeEnabled();
});

test('Enter in the review window adds the lead and moves on, even after you click the page', async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpcrm-enter-'));
  await page.goto(launchUrl);
  const off = await page.evaluate(async () => (await fetch('/api/settings/ai', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'off' }) })).status);
  expect(off).toBe(200);
  const shots = ['IMG_1.png', 'IMG_3.png'].map((n) => path.join(dir, n));
  for (const s of shots) await page.screenshot({ path: s });
  await page.locator('.topbar nav').getByRole('button', { name: 'Leads', exact: true }).click();
  await page.getByRole('button', { name: 'Import leads' }).click();
  await page.locator('input[type=file]:not([webkitdirectory])').first().setInputFiles(shots);
  await page.getByRole('button', { name: 'Check them now' }).click({ timeout: 45_000 });
  const dialog = page.getByRole('dialog', { name: 'Check this lead' });
  await expect(dialog).toContainText('page 1');
  const field = (label: RegExp) => dialog.locator('label.field', { hasText: label }).locator('input');
  await field(/^Name \*/).fill('Pat Page');
  await field(/^Contact phone \*/).fill('(614) 555-0177');
  await field(/^Street address \*/).fill('1 Main St');
  await field(/^State/).fill('OH');
  await field(/^County it was bought for \*/).fill('Franklin');
  // Zooming the page takes the cursor out of the fields; Enter still adds the lead.
  await dialog.getByRole('button', { name: 'Zoom in' }).click();
  await page.keyboard.press('Enter');
  await expect(dialog).toContainText('page 2');
  await expect(field(/^Name \*/)).toHaveValue('');
});
