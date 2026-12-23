import { test, expect } from '@playwright/test';
import { openAllHours, setCallingHours } from './callingHours';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 5199;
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

test('import a sheet, log calls by keyboard, and start an Appt set', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await page.goto(launchUrl);
  await expect(page).toHaveURL(`http://127.0.0.1:${PORT}/`);

  // Add the caller ID number used on Sideline.
  await page.getByRole('button', { name: 'Numbers' }).click();
  await page.getByPlaceholder('(614) 555-0199').fill('614-555-0199');
  await page.getByPlaceholder('e.g. Sideline').fill('Sideline');
  await page.getByRole('button', { name: 'Add number' }).click();
  await expect(page.getByRole('cell', { name: '(614) 555-0199' })).toBeVisible();

  // Import.
  await page.locator('.topbar nav').getByRole('button', { name: 'Leads', exact: true }).click();
  await page.getByRole('button', { name: 'Import leads' }).click();
  const file = path.join(dataDir, 'October leads.csv');
  fs.copyFileSync('test/fixtures/sample-leads.csv', file);
  // The file picker, not the folder picker next to it.
  await page.locator('input[type=file]:not([webkitdirectory])').setInputFiles(file);
  await expect(page.getByText('Match the columns')).toBeVisible();
  await expect(page.getByLabel('Column for Phone')).toHaveValue('Phone');
  await page.getByRole('button', { name: 'Continue' }).click();
  // The rows with no usable phone open in the review window; discard both.
  await expect(page.getByText('2 leads need a look')).toBeVisible();
  await page.screenshot({ path: 'test-results/import-preview.png', fullPage: true });
  await page.getByRole('button', { name: 'Check them now' }).click();
  await expect(page.getByRole('dialog', { name: 'Check this lead' })).toBeVisible();
  await expect(page.getByRole('dialog').getByText('no phone number')).toBeVisible();
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('dialog', { name: 'Check this lead' })).toContainText('row 6');
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // New imports go straight onto the call list (ticked by default).
  await expect(page.getByLabel('Add these leads to the call list')).toBeChecked();
  await page.getByRole('button', { name: 'Import 4 leads' }).click();
  await expect(page.getByText('Import finished')).toBeVisible();
  await expect(page.getByText('4 leads added to your call list')).toBeVisible();
  await page.getByRole('button', { name: 'Start calling' }).click();

  // Calling screen: first lead is selected and shows the phone.
  await expect(page.locator('.phone-big')).toBeVisible();
  const first = await page.locator('.lead-name').innerText();
  // The window title names the open lead by last name, and goes back to normal off the Calling screen.
  await expect(page).toHaveTitle(`LanceroCRM - ${first.trim().split(/\s+/).pop()}`);
  await page.locator('.topbar nav').getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveTitle('LanceroCRM');
  await expect(page.getByRole('heading', { name: 'Version and updates' })).toBeVisible();
  // Lancero is the only theme.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'lancero');
  await expect(page.locator('.topbar .brand')).toHaveText('LanceroCRM');
  await page.locator('.topbar nav').getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.lead-name')).toHaveText(first);
  await expect(page.getByLabel('Queue').locator('.queue-list li')).toHaveCount(4);
  await page.screenshot({ path: 'test-results/calling.png', fullPage: true });

  // Picked up: press 2, then Shift+1 for the Price objection (optional), then Enter. Enter saves and you stay on the lead; N moves on.
  await page.keyboard.press('2');
  const objections = page.getByRole('group', { name: 'Objections' });
  await expect(objections.getByRole('button')).toHaveText([/Price/, /Spouse/, /Already covered/, /Think about it/, /Health/, /Trust/, /Other/]);
  await page.keyboard.press('Shift+Digit1');
  await expect(objections.getByRole('button', { name: /Price/ })).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Enter');
  await expect(page.locator('.undo-bar')).toContainText(`Saved for ${first}`);
  await expect(page.locator('.undo-bar')).toContainText('Picked up');
  await expect(page.locator('.lead-name')).toHaveText(first);
  // Still on it, but crossed out in the list with the outcome and how many dials.
  const worked = page.getByLabel('Queue').locator('.queue-list li.done.selected');
  await expect(worked.locator('.badge.done')).toHaveText('Picked up, 1x');
  await expect(worked.locator('.name')).toHaveCSS('text-decoration-line', 'line-through');
  await page.getByLabel('Queue').screenshot({ path: 'test-results/queue-worked.png' });
  await page.keyboard.press('n');
  await expect(page.locator('.lead-name')).not.toHaveText(first);
  const second = await page.locator('.lead-name').innerText();
  await expect(page.locator('.topbar .stats')).toContainText('Leads called 1');
  await expect(page.locator('.topbar .stats')).toContainText('Pickups 1');
  // The worked lead stays in the list, greyed out.
  await expect(page.getByLabel('Queue').locator('.queue-list li')).toHaveCount(4);
  await expect(page.getByLabel('Queue').locator('.queue-list li.done')).toHaveCount(1);

  // Up arrow goes back to it and shows the call; down comes back.
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('.lead-name')).toHaveText(first);
  await expect(page.getByLabel('History').getByText('Picked up')).toBeVisible();
  // Your number → theirs, as on the call bar.
  await expect(page.getByLabel('History').locator('.from-id', { hasText: 'Sideline —' })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.lead-name')).toHaveText(second);
  // W and S move too (one hand on the keys).
  await page.keyboard.press('w');
  await expect(page.locator('.lead-name')).toHaveText(first);
  await page.keyboard.press('s');
  await expect(page.locator('.lead-name')).toHaveText(second);

  // Callback has no button any more, so 5 does nothing for a lead with no appointment.
  const firstSide = page.getByRole('group', { name: 'Outcome' }).getByRole('button');
  await expect(firstSide).toHaveText([/No answer/, /Picked up/, /Appt set/, /Bad number/, /Onspot!/]);
  await page.keyboard.press('5');
  await expect(page.locator('#callback-day')).toHaveCount(0);

  // Appt set: 3 asks for the day, with the calendar text one click away. Changed my mind: 1 saves No answer instead.
  await page.keyboard.press('3');
  await expect(page.locator('#callback-day')).toBeFocused();
  await expect(page.getByRole('button', { name: /^Copy #MP/ }).first()).toBeVisible();
  await page.locator('#callback-day').blur();
  await page.keyboard.press('1');
  await expect(page.locator('.undo-bar')).toContainText('No answer');
  await expect(page.locator('.lead-name')).toHaveText(second);
  await page.keyboard.press('n');
  await expect(page.locator('.lead-name')).not.toHaveText(second);
  await expect(page.getByLabel('Queue')).toContainText('2 to call · 2 done');
  const current = await page.locator('.lead-name').innerText();

  // Refresh keeps the list and the selected lead.
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await page.reload();
  await expect(page.locator('.lead-name')).toHaveText(current);
  await expect(page.getByLabel('Queue').locator('.queue-list li.done')).toHaveCount(2);

});

test('dial counter, undo, remapped keys, QR dialing and lead edits', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.phone-big')).toBeVisible();
  const lead = await page.locator('.lead-name').innerText();

  // Two dials back to back, no answer: → → then ← takes one off.
  const counter = page.getByLabel('Dials this attempt');
  await expect(counter).toContainText('1 dial');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(counter).toContainText('3 dials');
  await page.keyboard.press('<');
  await expect(counter).toContainText('2 dials');
  // No answer saves on its own key, without Enter.
  await page.keyboard.press('1');
  await expect(page.locator('.undo-bar')).toContainText('No answer · 2 dials');
  await expect(page.locator('.lead-name')).toHaveText(lead);
  await page.keyboard.press('n');
  await expect(page.locator('.lead-name')).not.toHaveText(lead);
  await expect(page.locator('.topbar .stats')).toContainText('Dials 4');

  // Undo goes back to that lead and puts the outcome back to fix.
  await page.keyboard.press('z');
  await expect(page.locator('.lead-name')).toHaveText(lead);
  await expect(page.getByLabel('History').getByText(/^Undone/)).toBeVisible();
  await expect(counter).toContainText('2 dials');
  await expect(page.getByRole('button', { name: /No answer/ })).toHaveClass(/active/);
  await expect(page.locator('.topbar .stats')).toContainText('Dials 2');
  await page.keyboard.press('Escape');
  // Appt set offers the appointment's day and time (optional). Type tomorrow at 2, then Enter.
  await page.keyboard.press('3');
  await expect(page.getByLabel('Appointment on (optional)')).toBeFocused();
  await page.keyboard.type('m');
  await page.getByLabel(/^At \(optional/).fill('2');
  await page.keyboard.press('Enter');
  await expect(page.locator('.undo-bar')).toContainText('Appt set · 2 dials');
  await expect(page.locator('.lead-name')).toHaveText(lead);
  await page.keyboard.press('n');
  await expect(page.locator('.lead-name')).not.toHaveText(lead);
  const next = await page.locator('.lead-name').innerText();

  // Settings: "next" moves to J, and a daily goal. No scripts or recording any more.
  await page.getByRole('button', { name: 'Settings' }).click();
  const nextRow = page.locator('table.shortcuts tr', { hasText: 'Next lead' });
  await nextRow.locator('.keycap').first().click();
  await expect(nextRow).toContainText('press a key');
  await page.keyboard.press('j');
  await expect(nextRow.locator('.keycap').first()).toHaveText('J');
  await expect(page.getByRole('heading', { name: 'Scripts' })).toHaveCount(0);
  await page.locator('.settings-grid').getByText('Dials').locator('input').fill('200');
  await page.locator('.settings-grid').getByText('Dials').locator('input').blur();
  await expect(page.locator('.topbar .stats .stat', { hasText: 'Dials' }).first()).toHaveAttribute('title', /goal of 200/);
  await expect(page.locator('.topbar .stats .tier-meter.goal')).toBeVisible();
  await page.screenshot({ path: 'test-results/settings.png', fullPage: true });

  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.lead-name')).toHaveText(next);
  // Dialing copies the number; there's no call timer any more. Headless Chromium on CI refuses the clipboard without this.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.keyboard.press('c');
  await expect(page.getByText(/^Copied /)).toBeVisible();
  await expect(page.locator('.timer')).toHaveCount(0);



  // Edit the lead's name, and give it two more numbers.
  await page.keyboard.press('e');
  const edit = page.getByRole('dialog', { name: 'Edit lead' });
  await expect(edit).toBeVisible();
  await page.getByLabel('First name').fill('Zed');
  for (const [i, [n, label]] of [['317-555-0161', 'Work'], ['317-555-0162', 'Spouse']].entries()) {
    await edit.getByRole('button', { name: 'Add a number' }).click();
    await edit.getByLabel(`Other number ${i + 1}`, { exact: true }).fill(n!);
    await edit.getByLabel(`Other number ${i + 1} label`).fill(label!);
  }
  await page.screenshot({ path: 'test-results/edit-other-numbers.png' });
  await edit.getByRole('button', { name: /^Save/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.lead-name')).toContainText('Zed');
  await expect(page.locator('.phones')).toContainText('Work');
  await expect(page.locator('.phones')).toContainText('(317) 555-0162');
  await page.screenshot({ path: 'test-results/calling-refined.png', fullPage: true });

  // J is now "next": every other lead in this list has been worked, so it says so.
  await page.keyboard.press('j');
  await expect(page.getByText(/worked the whole list/)).toBeVisible();

  // The top bar's numbers list today's leads behind them; one opens on the Calling screen.
  const goTo = await page.locator('.lead-name').innerText();
  await page.locator('.topbar .stats').getByRole('button', { name: /^Dials/ }).click();
  const today = page.getByRole('dialog', { name: 'Today: Dials' });
  await expect(today.locator('tbody tr').first()).toBeVisible();
  await page.screenshot({ path: 'test-results/today-dials.png' });
  const other = today.locator('tbody tr').filter({ hasNotText: goTo }).first();
  const name = (await other.locator('td').first().innerText()).trim();
  await other.click();
  await expect(today).toHaveCount(0);
  await expect(page.locator('.lead-name')).toHaveText(name);
  await expect(page.locator('.lookup-bar')).toBeVisible();
});

test('clear worked leads, add more from Leads, and look up an incoming call without losing the list', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.phone-big')).toBeVisible();
  const queue = page.getByLabel('Queue');

  // Worked leads stay until you clear them.
  await expect(queue.locator('.queue-list li.done')).toHaveCount(3);
  await queue.getByRole('button', { name: 'Clear worked' }).click();
  await expect(queue.locator('.queue-list li')).toHaveCount(1);
  await expect(queue.locator('.queue-list li.done')).toHaveCount(0);

  // Pick leads on the Leads page: everyone talked to before (no appointment), ticked and added to the bottom of the list.
  await page.getByRole('button', { name: 'Leads', exact: true }).click();
  await page.locator('.tri-filter[data-filter="Status"] summary').click();
  await page.locator('.tri-filter[data-filter="Status"]').getByRole('button', { name: /^Picked up, no appt/ }).click();
  await page.locator('.tri-filter[data-filter="Status"] summary').click();
  await page.getByLabel('Tick every lead shown').check();
  const add = page.getByRole('button', { name: /^Add \d+ ticked to call list$/ });
  const n = Number((await add.innerText()).match(/\d+/)![0]);
  expect(n).toBeGreaterThan(0);
  await add.click();
  await expect(page.getByText(`${n} lead${n === 1 ? '' : 's'} added to the call list`)).toBeVisible();
  await expect(page.locator('table.grid tbody').getByText('on call list')).toHaveCount(n);
  await page.screenshot({ path: 'test-results/leads-pick.png' });

  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(queue.locator('.queue-list li')).toHaveCount(n + 1);
  const current = await page.locator('.lead-name').innerText();
  const rows = n + 1;

  // L jumps to the lookup box; part of the number finds the lead, any status. Enter opens the top match.
  await page.keyboard.press('l');
  await expect(page.getByLabel('Look up a caller by phone number')).toBeFocused();
  await page.keyboard.type('614 555 0102');
  await expect(page.locator('.lookup-results li').first()).toContainText('Robert Ray');
  await page.keyboard.press('Enter');
  await expect(page.locator('.lead-name')).toHaveText('Robert Ray');
  await expect(page.locator('.lookup-bar')).toContainText('Your list on the left is unchanged');
  await expect(queue.locator('.queue-list li')).toHaveCount(rows);
  await page.screenshot({ path: 'test-results/lookup.png', fullPage: true });

  // Copy link gives a link to paste into the appointment; opening it later goes straight back to this lead.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'Copy link' }).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${PORT}/lead/[0-9a-f-]{36}$`));
  await page.getByRole('button', { name: 'Back to list' }).click();
  await expect(page.locator('.lead-name')).toHaveText(current);
  // The lead shown before loads slowly: its late answer must not replace the linked lead.
  const linked = link.split('/lead/')[1]!;
  const slow = /\/api\/leads\/[0-9a-f-]{36}$/;
  await page.route(slow, async (route) => {
    if (!route.request().url().endsWith(linked)) await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  await page.goto(link);
  await expect(page.locator('.lead-name')).toHaveText('Robert Ray');
  await expect(page).toHaveURL(/#calling$/);
  await expect(page.locator('.lookup-bar')).toContainText('Your list on the left is unchanged');
  await page.waitForTimeout(1000);
  await expect(page.locator('.lead-name')).toHaveText('Robert Ray');
  await page.unroute(slow);

  // Same outcome keys as always; saving goes back to where you were in the list.
  await page.keyboard.press('2');
  await page.keyboard.press('Enter');
  await expect(page.locator('.undo-bar')).toContainText('Saved for Robert Ray');
  await expect(page.locator('.lead-name')).toHaveText(current);
  await expect(page.locator('.lookup-bar')).toHaveCount(0);
  await expect(queue.locator('.queue-list li')).toHaveCount(rows);

  // Work the current lead, then leave the tab: the crossed-out lead is still there, and in Recent outcomes.
  const doneBefore = await queue.locator('.queue-list li.done').count();
  await page.keyboard.press('1');
  await expect(queue.locator('.queue-list li.done')).toHaveCount(doneBefore + 1);
  await page.getByRole('button', { name: 'Analytics', exact: true }).click();
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(queue.locator('.queue-list li.done')).toHaveCount(doneBefore + 1);
  await expect(queue.locator('.queue-list li.done', { hasText: current })).toHaveCount(1);
  await expect(page.locator('.recent')).toContainText('Robert Ray');
  await page.screenshot({ path: 'test-results/call-list.png' });
});

test('analytics: numbers open the calls behind them, and each tab shows its view', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Analytics', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Analytics/ })).toBeVisible();
  await page.getByRole('group', { name: 'Dates' }).getByRole('button', { name: 'All time' }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  const dials = page.locator('.summary-tiles div', { hasText: 'Dials' }).first().locator('button.num');
  await expect(dials).not.toHaveText('0');
  const attempts = await page.locator('.summary-tiles div', { hasText: 'Attempts' }).first().locator('button.num').innerText();
  await page.locator('.summary-tiles div', { hasText: 'Attempts' }).first().locator('button.num').click();
  const dialog = page.getByRole('dialog', { name: 'Attempts' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('tbody tr')).toHaveCount(Number(attempts));
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Local vs out-of-area caller ID' })).toBeVisible();
  await page.screenshot({ path: 'test-results/analytics-overview.png', fullPage: true });

  await page.getByRole('tab', { name: 'Lead types' }).click();
  await expect(page.getByRole('heading', { name: 'Conversion by lead type' })).toBeVisible();
  await page.screenshot({ path: 'test-results/analytics-lead-types.png', fullPage: true });
  await page.getByRole('tab', { name: 'Best time' }).click();
  await expect(page.locator('table.heat')).toBeVisible();
  await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Appts per call' }).click();
  await page.screenshot({ path: 'test-results/analytics-best-time.png', fullPage: true });
  await page.getByRole('tab', { name: 'Appointments' }).click();
  await expect(page.getByRole('heading', { name: 'Appointments', exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/analytics-appointments.png', fullPage: true });
  await page.getByRole('tab', { name: 'Trend' }).click();
  await expect(page.getByRole('figure', { name: /Counts/ })).toBeVisible();
  await page.getByRole('group', { name: 'Show these' }).getByText('Show rate').click();
  await expect(page.getByRole('figure', { name: /Rates: .*Show rate/ })).toBeVisible();
  await page.getByRole('figure', { name: /Counts/ }).locator('svg').hover();
  await page.screenshot({ path: 'test-results/analytics-trend.png', fullPage: true });
  await page.getByRole('tab', { name: 'Overview' }).click();
});

test('the funnel button on the Calling screen shows the animated funnel', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await page.getByRole('button', { name: 'Show my funnel' }).click();
  const dialog = page.getByRole('dialog', { name: 'My funnel' });
  await expect(dialog.getByRole('img', { name: /Funnel/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'All time' }).click();
  await page.waitForTimeout(1800); // let the numbers count up
  await dialog.screenshot({ path: 'test-results/funnel.png' });
  // Keys go to the funnel, not the Calling screen, and Escape closes it.
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.phone-big')).toBeVisible();
});

test('fix the lead type on every lead in a batch, and see it by lead type in Analytics', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Leads', exact: true }).click();
  const batchFilter = page.locator('.tri-filter[data-filter="Batch"]');
  await batchFilter.locator('summary').click();
  await batchFilter.locator('.tri-row').first().click();
  await batchFilter.locator('summary').click();
  const count = page.locator('.leads-tools .muted').first();
  await expect(count).not.toHaveText(/^0 leads/);
  const total = Number((await count.innerText()).match(/\d+/)![0]);
  await page.getByRole('button', { name: 'Change lead type' }).click();
  const dialog = page.getByRole('dialog', { name: 'Change lead type' });
  await dialog.getByLabel('New lead type').selectOption('C');
  await dialog.getByRole('button', { name: `Change ${total} lead${total === 1 ? '' : 's'}` }).click();
  await expect(page.getByText(/leads? changed to/)).toBeVisible();
  await expect(dialog).toHaveCount(0);
  const typeFilter = page.locator('.tri-filter[data-filter="Lead type"]');
  await typeFilter.locator('summary').click();
  await typeFilter.getByRole('button', { name: /^C\b/ }).first().click();
  await typeFilter.locator('summary').click();
  await expect(count).toHaveText(new RegExp(`^${total} lead`));

  await page.getByRole('button', { name: 'Analytics', exact: true }).click();
  await page.getByRole('group', { name: 'Dates' }).getByRole('button', { name: 'All time' }).click();
  await page.getByRole('tab', { name: 'Lead types' }).click();
  const byType = page.locator('.card', { has: page.getByRole('heading', { name: 'Conversion by lead type' }) });
  await expect(byType.locator('tbody tr').filter({ has: page.getByRole('cell', { name: /^C\b/ }) })).toHaveCount(1);
  await page.getByRole('tab', { name: 'Overview' }).click();
});

test('Leads ✓ / ✕ filters: ✓ statuses add up, ✕ leaves leads out; states and counties too', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Leads', exact: true }).click();
  const count = page.locator('.leads-tools .muted').first();
  await expect(count).toHaveText(/^[1-9]\d* leads?/);
  const filter = page.locator('.tri-filter[data-filter="Status"]');
  await filter.locator('summary').click();
  // Each status shows how many leads are in it. One click ✓, two clicks ✕.
  const box = (name: string) => filter.getByRole('button', { name: new RegExp(`^${name}`) });
  const inIt = async (name: string) => Number((await box(name).locator('.status-count').innerText()).match(/\d+/)![0]);
  const never = await inIt('Never called');
  const noAnswer = await inIt('No answer');
  await box('Never called').click();
  await expect(count).toHaveText(new RegExp(`^${never} lead`));
  await box('No answer').click();
  await expect(count).toHaveText(new RegExp(`^${never + noAnswer} lead`));
  await expect(filter.locator('summary')).toHaveText(/Never called, No answer/);
  // A second click on Never called turns it into ✕: never-called leads are left out of everything else.
  await box('Never called').click();
  await expect(box('Never called').locator('.tri-box')).toHaveText('✕');
  await expect(count).toHaveText(new RegExp(`^${noAnswer} lead`));
  await expect(filter.locator('summary')).toHaveText(/No answer, not Never called/);
  await page.screenshot({ path: 'test-results/status-filter.png' });
  await page.mouse.click(900, 600);
  // Counties search by state name too.
  const counties = page.locator('.tri-filter[data-filter="County"]');
  await counties.locator('summary').click();
  await counties.getByLabel('Search county').fill('ohio');
  await expect(counties.locator('.tri-row').first()).toContainText(', OH');
  await page.mouse.click(900, 600);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(filter.locator('summary')).toHaveText(/All statuses/);
});

test('leads open full screen like the Calling page, and step through the list', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Leads', exact: true }).click();
  const rows = page.locator('table.grid tbody tr');
  await expect(rows.first()).toBeVisible();
  // Leads come longest-ago-called first unless you pick another order; latest activity puts a callable lead second here.
  await expect(page.getByLabel('Order')).toHaveValue('called_oldest');
  await page.getByLabel('Order').selectOption('recent');
  // Which leads are shown, and how many on a page.
  await expect(page.getByLabel('Leads shown').first()).toHaveText(/^1–\d+ of \d+$/);
  await page.getByLabel('Leads per page').first().selectOption('25');
  await expect(page.getByLabel('Leads per page').first()).toHaveValue('25');
  // Every lead is in one lead-age band, or has no call-in date; the filter narrows the list.
  const all = await rows.count();
  const totals = await page.evaluate(async () => {
    const n = async (q: string) => (await (await fetch(`/api/leads${q}`)).json()).total as number;
    return { all: await n(''), bands: await Promise.all(['0_7', '8_30', '31_90', 'older', 'unknown'].map((b) => n(`?age=${b}`))) };
  });
  expect(totals.bands.reduce((a, b) => a + b, 0)).toBe(totals.all);
  const shown = page.waitForResponse((r) => r.url().includes('/api/leads?') && r.url().includes('age=unknown'));
  await page.getByLabel('Lead age').selectOption('unknown');
  await shown;
  await page.getByLabel('Lead age').selectOption('');
  await expect(rows).toHaveCount(all);
  // The name only: the cell also shows the lead's smart lists and tags (like its last button's).
  const nameIn = (i: number) => rows.nth(i).locator('td').nth(1).evaluate((td) => (td.firstChild?.textContent ?? '').trim());
  const first = await nameIn(0);
  const second = await nameIn(1);
  await rows.first().click();

  const viewer = page.getByRole('dialog', { name: 'Lead' });
  await expect(viewer).toBeVisible();
  await expect(viewer.locator('.lead-name')).toHaveText(first);
  await expect(viewer.getByLabel('Lead list').locator('.queue-list li.selected')).toContainText(first);
  // The page the lead came from, with the same zoom tools as Calling; no outcome buttons.
  await expect(viewer.getByLabel('Lead page').getByRole('button', { name: 'Zoom in' })).toBeVisible();
  await expect(viewer.locator('.outcomes')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/lead-viewer.png' });

  await page.keyboard.press('ArrowDown');
  await expect(viewer.locator('.lead-name')).toHaveText(second);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Call now takes the lead to the Calling page.
  await rows.nth(1).click();
  await expect(viewer.locator('.lead-name')).toHaveText(second);
  const callNow = viewer.getByRole('button', { name: 'Call now' });
  await callNow.click();
  await expect(page.getByLabel('Queue')).toBeVisible();
  await expect(page.getByLabel('Current lead').locator('.lead-name')).toHaveText(second);
});

test('API refuses requests without the access cookie', async ({ request }) => {
  const r = await request.get(`http://127.0.0.1:${PORT}/api/meta`);
  expect(r.status()).toBe(401);
});

test('save the call list, save as, load it back, and replace it from Leads', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  const queue = page.getByLabel('Queue');
  await expect(queue.locator('.queue-list li').first()).toBeVisible();
  const n = await queue.locator('.queue-list li').count();
  expect(n).toBeGreaterThan(0);

  // Save on a list that was never saved asks for a name, then saves without touching the list.
  await expect(queue.getByText('Unsaved list')).toBeVisible();
  await queue.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByLabel('Saved list name').fill('Old area');
  await page.getByRole('dialog', { name: 'Save call list as' }).getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved as "Old area"')).toBeVisible();
  await expect(queue.getByText('List: Old area')).toBeVisible();
  await expect(queue.getByRole('button', { name: 'Saved', exact: true })).toBeDisabled();
  await expect(queue.locator('.queue-list li')).toHaveCount(n);

  // Save as the same name offers to replace it rather than making a second one.
  await queue.getByRole('button', { name: 'Save as…' }).click();
  await expect(page.getByLabel('Saved list name')).toHaveValue('Old area');
  await expect(page.getByRole('button', { name: 'Replace "Old area"' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Clearing a saved, unchanged list doesn't ask to save it again.
  await queue.getByRole('button', { name: 'Clear list' }).click();
  await expect(page.getByRole('alertdialog').getByText('saved as Old area')).toBeVisible();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Clear list' }).click();
  await expect(page.getByText('Your call list is empty.')).toBeVisible();

  // Load it back: same leads, and it carries its name.
  await queue.getByRole('button', { name: 'Load… (1)' }).click();
  await expect(page.getByText(`of ${n} left to call`)).toBeVisible();
  await page.getByRole('button', { name: 'Load Old area' }).click();
  await expect(queue.locator('.queue-list li')).toHaveCount(n);
  await expect(queue.getByText('List: Old area')).toBeVisible();
  await page.screenshot({ path: 'test-results/save-load.png' });

  // Replace it from Leads with every lead talked to before (no appointment). It's saved, so nothing to keep.
  await page.getByRole('button', { name: 'Leads', exact: true }).click();
  await page.locator('.tri-filter[data-filter="Status"] summary').click();
  await page.locator('.tri-filter[data-filter="Status"]').getByRole('button', { name: /^Picked up, no appt/ }).click();
  await page.locator('.tri-filter[data-filter="Status"] summary').click();
  await page.getByLabel(/Replace the call list/).check();
  await page.getByRole('button', { name: /^Replace with all \d+ matching$/ }).click();
  await expect(page.getByRole('alertdialog').getByText('saved as Old area')).toBeVisible();
  await page.screenshot({ path: 'test-results/replace-list.png' });
  await page.getByRole('button', { name: 'Replace call list' }).click();
  await expect(page.getByText(/^Call list replaced/)).toBeVisible();

  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await queue.getByRole('button', { name: 'Load… (1)' }).click();
  await expect(page.getByRole('dialog', { name: 'Load a call list' }).getByText('Old area')).toBeVisible();
  await page.screenshot({ path: 'test-results/saved-lists.png' });
});

test('"called me back": one key on the Calling screen, or the tick on any lead page', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  const queue = page.getByLabel('Queue');
  await expect(page.locator('.phone-big')).toBeVisible();
  const name = (await page.locator('.lead-name').innerText()).trim();
  const tick = page.getByLabel(/Called me back/);
  await expect(tick).not.toBeChecked();
  await page.keyboard.press('k');
  await expect(tick).toBeChecked();
  await expect(page.getByText(`${name} called you back ✓`)).toBeVisible();
  await expect(queue.locator('li.selected').getByText('✓ called back')).toBeVisible();
  await page.screenshot({ path: 'test-results/called-back.png' });
  await page.keyboard.press('k');
  await expect(tick).not.toBeChecked();
  await expect(queue.locator('li.selected').getByText('✓ called back')).toHaveCount(0);

  // On the Leads page lead view, the tick works too and shows back on the Calling screen.
  await page.getByRole('button', { name: 'Leads', exact: true }).click();
  await page.locator('table.grid tbody tr', { hasText: name }).first().click();
  const viewer = page.getByRole('dialog', { name: 'Lead' });
  await viewer.getByLabel(/Called me back/).check();
  await expect(viewer.getByLabel(/Called me back/)).toBeChecked();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(queue.locator('li', { hasText: name }).getByText('✓ called back')).toBeVisible();
});

test('Do not call is a tick beside the outcome, toggled with X', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.phone-big')).toBeVisible();
  const lead = await page.locator('.lead-name').innerText();
  await page.keyboard.press('x');
  await expect(page.getByLabel('Do not call')).toBeChecked();
  await page.keyboard.press('x');
  await expect(page.getByLabel('Do not call')).not.toBeChecked();
  // X, then 2 and Enter: Picked up with the tick. The lead goes to the dead pile.
  await page.keyboard.press('x');
  await page.keyboard.press('2');
  await page.keyboard.press('Enter');
  await expect(page.locator('.undo-bar')).toContainText('Picked up, do not call');
  // You stay on the lead, now in the dead pile.
  await expect(page.locator('.lead-name')).toHaveText(lead);
  await expect(page.getByText('Asked not to be called again. This lead is in the dead pile.')).toBeVisible();
  await expect(page.getByLabel('History').getByText('do not call')).toBeVisible();
});

test('each lead opens at the top of the middle panel, not where the last one was scrolled to', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 600 });
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.phone-big')).toBeVisible();
  const body = page.locator('.lead-panel > .body');
  const first = await page.locator('.lead-name').innerText();
  await body.evaluate((b) => { b.scrollTop = b.scrollHeight; });
  expect(await body.evaluate((b) => b.scrollTop)).toBeGreaterThan(0);
  // Open another lead from the list.
  await page.locator('.queue-list li').filter({ hasNotText: first }).first().click();
  await expect(page.locator('.lead-name')).not.toHaveText(first);
  await expect.poll(() => body.evaluate((b) => b.scrollTop)).toBe(0);
});

test('buttons by condition: a lead with an appointment gets the appointment buttons; a prezi goes back to be called', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.lead-panel')).toBeVisible();
  const callButtons = page.getByRole('group', { name: 'Outcome', exact: true });
  const lookUp = async (who: string) => {
    await page.keyboard.press('l');
    await page.keyboard.type(who);
    await expect(page.getByRole('option').first()).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.locator('.lead-name')).toHaveText(who);
  };
  // Ann Lee had an appointment set earlier: she's in the smart list "Has an appointment", so she gets its buttons.
  await lookUp('Ann Lee');
  // The time typed on Appt set shows until Unitrust sends its own.
  await expect(page.getByLabel('Current lead').locator('.appt-when')).toContainText('Tomorrow');
  await expect(page.getByLabel('Current lead').locator('.appt-when')).toContainText('not in Unitrust yet');
  const outcomes = page.getByRole('group', { name: 'Appointment outcome' });
  await expect(outcomes.getByRole('button')).toHaveText([/No show/, /Appt picked up/, /Presentation/, /Sale/, /Rescheduled/]);
  // M shows every button, and back.
  await page.keyboard.press('m');
  await expect(page.getByLabel('Every button')).toBeChecked();
  await expect(callButtons).toContainText('No answer');
  await expect(callButtons).toContainText('Sale');
  await page.keyboard.press('m');
  await expect(outcomes).toBeVisible();
  await page.screenshot({ path: 'test-results/appointment-side.png', fullPage: true });
  // 3, Enter: Presentation. She comes back to be called, tagged as a prezi, with the call buttons.
  await page.keyboard.press('3');
  await page.keyboard.press('Enter');
  await expect(page.locator('.undo-bar')).toContainText('Presentation');
  await lookUp('Ann Lee');
  await expect(page.getByLabel('Current lead').locator('.status-chip', { hasText: 'Presentations' })).toBeVisible();
  await expect(callButtons).toContainText('No answer');
});

test('call history: change the caller ID on ticked calls', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Numbers' }).click();
  await page.getByPlaceholder('(614) 555-0199').fill('614-555-0188');
  await page.getByPlaceholder('e.g. Sideline').fill('Office');
  await page.getByRole('button', { name: 'Add number' }).click();
  await expect(page.getByRole('cell', { name: '(614) 555-0188' })).toBeVisible();

  await page.getByRole('button', { name: 'Call history' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Sideline (614) 555-0199' }).nth(1)).toBeVisible();
  // Tick the first and shift-click the second: both are ticked.
  await page.getByRole('checkbox', { name: /^Tick the call to/ }).nth(0).click();
  await page.getByRole('checkbox', { name: /^Tick the call to/ }).nth(1).click({ modifiers: ['Shift'] });
  await page.getByLabel('New caller ID').selectOption({ label: 'Office (614) 555-0188' });
  await page.screenshot({ path: 'test-results/change-caller-id.png', fullPage: true });
  await page.getByRole('button', { name: 'Change 2 ticked' }).click();
  await expect(page.locator('.toast')).toContainText('Caller ID changed to Office (614) 555-0188 on 2 calls');
  await expect(page.getByRole('row').filter({ hasText: 'Office (614) 555-0188' })).toHaveCount(2);
  await expect(page.getByRole('button', { name: /^Change/ })).toBeDisabled();
  // The caller ID filter shows only the calls from that number.
  await page.getByLabel('Only calls from').selectOption({ label: 'Office (614) 555-0188' });
  await expect(page.getByRole('checkbox', { name: /^Tick the call to/ })).toHaveCount(2);
});

test('narrow windows: the lead and its outcome buttons come first, nothing runs off the side', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.phone-big')).toBeVisible();
  const box = async (sel: string) => (await page.locator(sel).first().boundingBox())!;
  for (const [width, height] of [[960, 1040], [480, 700]] as const) {
    await page.setViewportSize({ width, height });
    // The outcome buttons are on screen without scrolling, and the page is no wider than the window.
    await expect(page.getByRole('group', { name: 'Outcome' }).getByRole('button', { name: /No answer/ })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const lead = await box('.lead-panel');
    expect(lead.width).toBeGreaterThan(width * 0.6 - 40);
  }
  // Side by side at half a big screen; stacked with the lead on top when narrower.
  await page.setViewportSize({ width: 960, height: 1040 });
  expect((await box('.queue-panel')).x).toBeLessThan((await box('.lead-panel')).x);
  await page.setViewportSize({ width: 480, height: 700 });
  expect((await box('.lead-panel')).y).toBeLessThan((await box('.queue-panel')).y);
});

test('Onspot!: one press saves the Appt set for now and switches to the appointment buttons, ticked Onspot', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await expect(page.locator('.phone-big')).toBeVisible();
  const lead = await page.locator('.lead-name').innerText();
  await expect(page.getByRole('group', { name: 'Outcome', exact: true })).toBeVisible();
  await page.getByRole('group', { name: 'Outcome', exact: true }).getByRole('button', { name: /Onspot!/ }).click();
  await expect(page.locator('.undo-bar')).toContainText('Onspot!');
  await expect(page.locator('.lead-name')).toHaveText(lead);
  await expect(page.getByRole('group', { name: 'Appointment outcome' })).toBeVisible();
  await expect(page.locator('.onspot-ticket')).toHaveText('✓ Onspot');
  await page.screenshot({ path: 'test-results/on-the-spot.png', fullPage: true });
  // When it's done: 4, Enter logs the sale and moves on.
  await page.keyboard.press('4');
  await page.keyboard.press('Enter');
  await expect(page.locator('.undo-bar')).toContainText(new RegExp(`Saved for ${lead}( · [^:]+)?: Sale`));
  await expect(page.getByLabel('Current lead').locator('.status-chip', { hasText: 'Sold' })).toBeVisible();
});

test('never dial: the tick on a lead keeps it off the list, with Add anyway, a red banner and a question before dialing', async ({ page }) => {
  await page.goto(launchUrl);
  const origin = new URL(page.url()).origin;
  // A callable lead, off the list, marked never dial.
  const rows = (await (await page.request.get(`${origin}/api/leads?not_on_list=1`)).json()).rows as { id: string; first_name: string; last_name: string; callable: boolean }[];
  const pick = rows.find((r) => r.callable && r.first_name && r.last_name)!;
  const who = { lead_id: pick.id, name: `${pick.first_name} ${pick.last_name}` };

  // From Leads: open the lead and tick Never dial; then she's skipped, and the toast says so and offers her.
  await page.getByRole('button', { name: 'Leads', exact: true }).click();
  await page.getByPlaceholder('Search name, county, phone, or area code').fill(who.name);
  await expect(page.locator('table.grid tbody tr')).toHaveCount(1);
  await page.locator('table.grid tbody tr').first().click();
  await page.getByRole('dialog', { name: 'Lead' }).locator('label.never').click();
  await expect(page.getByText(`${who.name} won't be dialed or put on the call list`)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByLabel('Tick every lead shown').check();
  await page.getByRole('button', { name: 'Add 1 ticked to call list' }).click();
  await expect(page.locator('.toast')).toContainText('0 leads added to the call list; 1 skipped');
  await page.locator('.toast').getByRole('button', { name: 'See skipped' }).click();
  const dlg = page.getByRole('dialog', { name: 'Skipped: never dial' });
  await expect(dlg).toContainText('Never dial');
  await page.screenshot({ path: 'test-results/never-dial-skipped.png' });
  await dlg.getByRole('button', { name: `Add ${who.name} anyway` }).click();
  await expect(page.getByText(`${who.name} added to the call list anyway`)).toBeVisible();
  await expect(dlg).toHaveCount(0);

  // On the Calling screen: a red banner, and dialing asks first.
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  await page.getByLabel('Queue').locator('.queue-list li', { hasText: who.name }).click();
  await expect(page.locator('.lead-name')).toHaveText(who.name);
  await expect(page.getByRole('alert').filter({ hasText: 'Do not call' })).toContainText('Do not call: marked Never dial');
  await page.screenshot({ path: 'test-results/never-dial-banner.png', fullPage: true });
  let asked = '';
  page.once('dialog', (d) => { asked = d.message(); void d.dismiss(); });
  await page.locator('.lead-panel').getByRole('button', { name: /^Copy number/ }).first().click();
  await expect.poll(() => asked).toBe(`${who.name} is marked never dial (Never dial). Dial anyway?`);
});

test('Lancero theme: a picked outcome stays gold with dark text, so it can be read', async ({ page }) => {
  await page.goto(launchUrl);
  await page.getByRole('button', { name: 'Calling', exact: true }).click();
  const appt = page.locator('.outcomes button', { hasText: 'Appt set' });
  await appt.click();
  await expect(appt).toHaveClass(/active/);
  await expect(appt).toHaveCSS('background-color', 'rgb(200, 163, 90)');
  await expect(appt).toHaveCSS('color', 'rgb(22, 18, 10)');
  await page.keyboard.press('Escape');
});

test('calling hours: outside them where the lead is, a warning shows and dialing asks first', async ({ page }) => {
  // An hour 12 hours from now in Eastern time: outside it for every sample lead (Eastern or Central).
  const now = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date())) % 24;
  const from = (now + 12) % 24;
  await setCallingHours(launchUrl, from, from + 1);
  try {
    await page.goto(launchUrl);
    await page.getByRole('button', { name: 'Calling', exact: true }).click();
    await expect(page.locator('.phone-big')).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: 'outside your calling hours' })).toBeVisible();
    const asked: string[] = [];
    page.on('dialog', (d) => { asked.push(d.message()); void d.dismiss(); });
    await page.locator('.phones').getByRole('button', { name: /^(Copy number|Call)/ }).first().click();
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect(asked[0]).toContain('outside your calling hours');
  } finally {
    await openAllHours(launchUrl);
  }
});
