import { test, expect } from '@playwright/test';
import { openAllHours } from './callingHours';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Calling from the computer, before Twilio is set up: the practice phone rings, "answers", hangs up on H, and the
// call saved after it carries its ring and talk time. The call bar under the tabs shows all of it.

const PORT = 5197;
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
  if (server && server.exitCode === null) {
    await new Promise((r) => { server.once('exit', r); server.kill('SIGTERM'); setTimeout(r, 5000); });
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

test('call from the computer with the practice phone, redial, hang up, save', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await page.goto(launchUrl);

  await page.getByRole('button', { name: 'Numbers' }).click();
  await page.getByPlaceholder('(614) 555-0199').fill('614-555-0199');
  await page.getByPlaceholder('e.g. Sideline').fill('Line A');
  await page.getByRole('button', { name: 'Add number' }).click();
  await expect(page.getByRole('cell', { name: '(614) 555-0199' })).toBeVisible();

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

  // Settings → Calling: call from this computer. Twilio's setup shows, with the practice phone until it's done.
  await page.locator('.topbar nav').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByText('Call from this computer').click();
  await expect(page.getByRole('heading', { name: 'Calling from this computer (Twilio)' })).toBeVisible();
  await expect(page.getByText(/Still needed: your Twilio Account SID and API key and the SID of your TwiML App/)).toBeVisible();
  await expect(page.getByText('<Client>crm</Client>')).toBeVisible();
  // Your own greeting: record one, or pick a file; until then Twilio reads the text, after a short pause.
  await expect(page.getByRole('button', { name: '● Record a greeting' })).toBeVisible();
  await expect(page.getByText('<Pause length="1"/>')).toBeVisible();
  await page.screenshot({ path: 'test-results/phone-settings.png', fullPage: true });

  await page.locator('.topbar nav').getByRole('button', { name: 'Calling', exact: true }).click();
  const bar = page.getByRole('region', { name: 'Phone' });
  await expect(bar).toContainText('Practice phone');
  await expect(bar).toHaveClass(/idle/);
  await expect(page.locator('.phone-big')).toBeVisible();
  const first = (await page.locator('.lead-name').innerText()).trim();
  await expect(bar.getByRole('button', { name: `Call ${first}` })).toBeVisible();
  await page.screenshot({ path: 'test-results/call-bar-idle.png' });

  // First dial: rings, and you hang up before anyone answers. The bar goes red with why, then dark again.
  await page.keyboard.press('c');
  await expect(bar).toContainText('ringing');
  await expect(bar).toHaveClass(/live/);
  await expect(bar).toContainText(first);
  await page.keyboard.press('h');
  await expect(bar).toContainText('Hung up · rang');
  await expect(bar).toHaveClass(/ended/);
  // The outcomes pop up when the call ends. No dial counter: calls count themselves.
  const pop = page.getByRole('dialog', { name: 'How did the call go?' });
  await expect(pop).toBeVisible();
  await expect(page.locator('.dial-counter')).toHaveCount(0);
  await expect(bar).toHaveClass(/idle/, { timeout: 5000 });
  // Redial (the bar's Call button, above the popup), which closes the popup: it answers, you talk, hang up.
  await bar.getByRole('button', { name: `Call ${first}` }).click();
  await expect(bar).toContainText('On a call:', { timeout: 10_000 });
  // Your caller ID, an arrow, then who you're calling.
  await expect(bar.locator('.from-id')).toContainText('(614) 555-0199');
  await expect(bar.locator('.call-arrow')).toBeVisible();
  await expect(pop).toHaveCount(0);
  await bar.getByRole('button', { name: 'Keypad' }).click();
  await expect(page.getByLabel('Keypad').getByRole('button', { name: '5' })).toBeVisible();
  await page.screenshot({ path: 'test-results/call-bar-on-call.png' });
  await page.keyboard.press('h');
  await expect(bar).toContainText('You hung up · talked');
  await expect(page.getByLabel('Keypad')).toHaveCount(0);
  await expect(pop).toContainText('2 dials');
  await page.screenshot({ path: 'test-results/call-bar-ended.png' });

  // No answer saves at once, with both dials.
  await page.keyboard.press('1');
  await expect(page.locator('.undo-bar')).toContainText('2 dials');
  const calls = await (await page.request.get(`http://127.0.0.1:${PORT}/api/calls`)).json();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ provider: 'fake', dial_count: 2 });
  expect(calls[0].ring_seconds).toBeGreaterThanOrEqual(3);
  const diag = await (await page.request.get(`http://127.0.0.1:${PORT}/api/phone/diagnostics`)).json();
  expect(diag.dials).toEqual([]);

  // You stay on the lead after saving; N moves on, and nothing calls on its own: the bar stays idle.
  await expect(page.locator('.lead-name')).toHaveText(first);
  await page.keyboard.press('n');
  await expect(page.locator('.lead-name')).not.toHaveText(first);
  const second = (await page.locator('.lead-name').innerText()).trim();
  // Onspot!: the appointment is set for now and the popup goes straight on to how it went.
  await page.keyboard.press('o');
  await expect(page.locator('.undo-bar')).toContainText('Onspot!');
  await expect(pop.getByRole('group', { name: 'Appointment outcome' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pop).toHaveCount(0);
  await expect(bar).toContainText(second);
  await page.waitForTimeout(1000);
  await expect(bar).toHaveClass(/idle/);

  // A callback: the practice phone rings as if the lead on screen called. Answer opens their lead.
  const caller = (await page.locator('.lead-name').innerText()).trim();
  await expect(bar).toHaveClass(/idle/, { timeout: 5000 });
  await bar.getByRole('button', { name: 'Practice a callback' }).click();
  await expect(bar).toHaveClass(/ringing-in/);
  await expect(bar).toContainText('Calling you:');
  await expect(bar).toContainText(caller);
  await expect(bar.getByRole('timer')).toHaveText(/Answer within (2[0-5]|1\d)s/);
  await page.screenshot({ path: 'test-results/call-bar-incoming.png' });
  // It covers nothing: what's under it can still be used while it rings.
  await page.getByPlaceholder(/Incoming call\? Type their number/).click();
  await page.keyboard.press('Escape');
  await bar.getByRole('button', { name: 'Answer' }).click();
  await expect(bar).toContainText('They called:');
  await expect(page.locator('.lead-name')).toHaveText(caller);
  await page.keyboard.press('h');
  await expect(bar).toContainText('You hung up · talked');

  // Someone calls from a number no lead has: look it up, Enter starts a blank lead, and you call it from there.
  await page.keyboard.press('l');
  await page.keyboard.type('(317) 555-0177');
  await expect(page.locator('.lookup-results li').first()).toContainText('Enter starts a blank lead for (317) 555-0177');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Started a blank lead for (317) 555-0177')).toBeVisible();
  await expect(page.locator('.lead-name')).toHaveText('(no name)');
  await page.keyboard.press('c');
  await expect(bar).toContainText('(317) 555-0177');
  // C again hangs up, like H.
  await page.keyboard.press('c');
  await expect(bar).toContainText('ung up');
  await page.keyboard.press('1');
  await expect(page.locator('.undo-bar')).toContainText('Saved for this lead: No answer');
  const blank = (await (await page.request.get(`http://127.0.0.1:${PORT}/api/calls`)).json()).find((c: { phone_e164?: string; to_e164?: string }) => (c.to_e164 ?? c.phone_e164) === '+13175550177');
  expect(blank).toMatchObject({ provider: 'fake', dial_count: 1 });
  // A call stuck on (one that won't hang up): Restart phone ends it and signs the phone in again.
  await bar.getByRole('button', { name: /^Call / }).click();
  await expect(bar).toHaveClass(/live/);
  await bar.getByRole('button', { name: /Restart phone/ }).click();
  await expect(bar).toContainText('Hung up · rang');
  await expect(bar).toHaveClass(/idle/, { timeout: 5000 });
  await expect(bar).toContainText('Practice phone');
  await page.keyboard.press('Escape');
  // Typing the number again finds that lead.
  await page.keyboard.press('l');
  await page.keyboard.type('3175550177');
  await expect(page.locator('.lookup-results li').first()).toContainText('No name');
  await page.keyboard.press('Escape');

  // Settings has no "Calls to check" list any more.
  await page.locator('.topbar nav').getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Calling from this computer (Twilio)' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Calls to check' })).toHaveCount(0);

  // New number (Numbers page, Replace): before Twilio is set up, it says so instead of buying anything.
  await page.locator('.topbar nav').getByRole('button', { name: 'Numbers', exact: true }).click();
  await page.getByRole('button', { name: 'Replace' }).click();
  const dlg = page.getByRole('dialog', { name: 'New number' });
  await expect(dlg).toContainText('Replaces (614) 555-0199, which is retired as burned.');
  await expect(dlg.getByLabel('Area code')).toHaveValue('614');
  await expect(page.locator('.toast')).toContainText('save your Twilio Account SID and API key first');
  await page.screenshot({ path: 'test-results/phone-new-number.png', fullPage: true });
  // Near a town: spelling is forgiven, and you pick from the towns it finds.
  await dlg.getByLabel('Town or ZIP').fill('laporte');
  const towns = dlg.getByRole('listbox', { name: 'Towns' });
  await expect(towns.getByRole('button', { name: /^La Porte, IN/ })).toBeVisible();
  await dlg.screenshot({ path: 'test-results/new-number-town.png' });
  await towns.getByRole('button', { name: /^La Porte, IN/ }).click();
  await expect(dlg.getByLabel('Town or ZIP')).toHaveValue('La Porte, IN');
  // Any distance, up to Twilio's 500 miles.
  await dlg.getByLabel('Miles').fill('900');
  await dlg.getByLabel('Miles').press('Enter');
  await expect(dlg.getByLabel('Miles')).toHaveValue('500');
  await dlg.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('cell', { name: '(614) 555-0199' })).toBeVisible();
  // Rename a number right in the list.
  const label = page.getByLabel('Label for (614) 555-0199');
  await label.fill('Columbus line');
  await label.press('Enter');
  await page.reload();
  await expect(page.getByLabel('Label for (614) 555-0199')).toHaveValue('Columbus line');
});

test('3-way calls with the practice phone: add a caller, hold the lead, hang up on them', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await page.goto(launchUrl);
  await page.locator('.topbar nav').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByText('Add a caller and Hold on calls').click();
  await expect(page.getByText('3-way calls on', { exact: true })).toBeVisible();
  await expect(page.getByText('<Conference beep="false"', { exact: false })).toBeVisible();

  await page.locator('.topbar nav').getByRole('button', { name: 'Calling', exact: true }).click();
  const bar = page.getByRole('region', { name: 'Phone' });
  await bar.getByRole('button', { name: /^Call / }).click();
  await expect(bar).toContainText('On a call:', { timeout: 10_000 });
  await bar.getByRole('button', { name: 'Add a caller' }).click();
  const panel = page.getByLabel('3-way call');
  await panel.getByLabel('Number to add').fill('(317) 555-0100');
  await panel.getByRole('button', { name: 'Call them in' }).click();
  await expect(panel).toContainText('(317) 555-0100 ringing');
  await expect(panel).toContainText('on the call', { timeout: 5000 });
  await expect(bar).toContainText('3-way · 1 more');
  await bar.getByRole('button', { name: 'Hold the lead' }).click();
  await expect(bar).toContainText('Lead on hold');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'test-results/call-bar-3way.png' });
  await bar.getByRole('button', { name: 'Take the lead off hold' }).click();
  await panel.getByRole('button', { name: 'Hang up on them' }).click();
  await expect(panel).toContainText('hung up');
  await expect(bar).not.toContainText('3-way ·');
  await page.keyboard.press('h');
  await expect(bar).toContainText('You hung up');
});
