import { beforeAll, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tempDb, tempConfig, dueLeads } from '../helpers.js';
import { makeLeadPdf, FAKE } from '../pdfFixtures.js';
import { readPdfText } from '../../src/server/domain/pdfReader.js';
import {
  createPdfDraft, createSheetDraft, DraftWorker, getDraftView, reviewRow, setRowsType, leaveOutRows, commitDraft, deleteDraft, listDrafts,
} from '../../src/server/domain/drafts.js';
import { Secrets } from '../../src/server/ai/settings.js';
import type { PageReader } from '../../src/server/ai/readers.js';
import { AiError, AiSignInError } from '../../src/server/ai/readers.js';
import Database from 'better-sqlite3';
import { migrate } from '../../src/server/db/connection.js';
import { uuidv7 } from '../../src/server/ids.js';
import type { ParsedSheet } from '../../src/server/domain/spreadsheet.js';

// pdf.js loads on first use (pdfReader.ts). Load it before the tests, so a slow first load (Windows CI) doesn't
// count against the first test's time limit.
beforeAll(() => import('pdfjs-dist/legacy/build/pdf.mjs'), 120_000);

/** Stands in for Claude: answers for a scanned card, with one digit group it isn't sure of. */
const fakeReader = (calls: number[] = []): PageReader => ({
  name: 'ai:fake:test',
  async read() {
    calls.push(1);
    return {
      extractor: 'ai:fake:test',
      cost_usd: 0.002,
      answer: {
        is_lead: true,
        layout: 'mailer_card',
        turn: '0',
        fields: {
          full_name: 'Casey Cardholder', coborrower: null, age: null, lender: 'HALLMARK HM MTG LLC', loan_amount: '$147,184',
          address: '2505 Sample Dr', city: 'Fort Wayne', state: 'IN', zip: '46809', county: null, source_lead_id: null,
          callin_date: null, phone: null,
        },
        other_phones: [],
        details: [],
        uncertain: [{ field: 'phone', best_reading: '260-555-0186', reason: 'the middle digits are hard to read' }],
        notes: 'Mailer card; phone is handwritten.',
      },
    };
  },
});

describe('PDF page reader', () => {
  it('reads typed pages by label and column, joins two-line names, flags double values, and handles rotated pages', async () => {
    const pdf = await makeLeadPdf([FAKE[0]!, 'scan', FAKE[1]!]);
    const pages = await readPdfText(pdf);
    expect(pages.map((p) => p.kind)).toEqual(['text', 'no_text', 'text']);
    expect(pages[0]!.fields).toMatchObject({
      source_lead_id: '900000001', callin_date: '7/15/2026 11:31 AM EDT', full_name: 'ALEX SAMPLEPERSON', age: '61',
      coborrower: 'No', lender: 'EXAMPLE FEDERAL C', address: '100 W TEST ST', city: 'SOUTH BEND', state: 'IN', zip: '46619',
      county: 'ST JOSEPH', phone: '(574) 555-0100', phone3: '(574) 555-0100',
    });
    expect(pages[0]!.fields.phone2).toBeUndefined();
    expect(pages[0]!.extra['Last Action']).toBe('INCOMPLETE');
    // Rotated page with a hidden second Last Action and an alternate number.
    const p2 = pages[2]!;
    expect(p2.fields).toMatchObject({ full_name: 'JORDAN TESTER', age: '54', zip: '46514', phone: '(574) 555-0112', phone2: '(574) 555-0113', phone3: '(574) 555-0111', tobacco: 'No' });
    expect(p2.issues).toEqual([expect.objectContaining({ field: 'extra:Last Action', blocking: false })]);
    expect(p2.extra['Health history (heart attack, stroke, cancer, diabetes)']).toBe('No');
  });

  it('a ZIP code printed left of its label still goes in ZIP, not State', async () => {
    const pages = await readPdfText(await makeLeadPdf([{ ...FAKE[0]!, zipX: 120 }, { ...FAKE[0]!, state: undefined, zipX: 60 }]));
    expect(pages[0]!.fields).toMatchObject({ state: 'IN', zip: '46619', county: 'ST JOSEPH' });
    expect(pages[1]!.fields.state).toBeUndefined();
    expect(pages[1]!.fields.zip).toBe('46619');
    expect(pages[0]!.issues).toEqual([]);
  });
});

describe('PDF import drafts', () => {
  async function setup(pages: Parameters<typeof makeLeadPdf>[0], reader: PageReader | null = fakeReader()) {
    const { c, db } = tempDb();
    const worker = new DraftWorker(db, Secrets.inDataDir(c.dataDir));
    worker.readerOverride = reader;
    const bytes = Buffer.from(await makeLeadPdf(pages));
    const { id } = createPdfDraft(db, c.importsDir, { fileName: 'IN_574_1-4.pdf', bytes, fileModified: '2026-10-01T12:00:00.000Z' });
    await worker.run(id);
    return { c, db, worker, id };
  }

  it('reads typed pages itself, sends scans to the AI, and holds the import until the scan is reviewed', async () => {
    const calls: number[] = [];
    const dup = { ...FAKE[0]!, name: ['ALEX', 'SAMPLEPERSON'] }; // same lead printed twice
    const { c, db, id } = await setup([FAKE[0]!, 'scan', FAKE[1]!, dup], fakeReader(calls));
    expect(calls.length).toBe(1);
    let v = getDraftView(db, id);
    expect(v.status).toBe('review');
    expect(v.progress).toMatchObject({ phase: 'done', total: 4, ai_total: 1, ai_done: 1, ai_failed: 0, reader: 'ai:fake:test' });
    expect(v.rows.map((r) => r.review)).toEqual(['auto', 'needs_review', 'auto', 'auto']);
    const scan = v.rows[1]!;
    expect(scan.extractor).toBe('ai:fake:test');
    expect(scan.issues.find((i) => i.field === 'phone')!.message).toMatch(/best reading: 260-555-0186/);
    expect(v.rows[3]!.status).toBe('duplicate_in_file');
    // Counties come from the page ("ELKHART COUNTY" is Elkhart), or from the ZIP when the page has none.
    expect(v.summary.by_county.map((x) => [x.county_key, x.count])).toEqual([['IN|ST JOSEPH', 1], ['IN|ELKHART', 1]]);

    expect(() => commitDraft(db, c.importsDir, id, { name: 'Oct order' })).toThrow(/1 lead still needs a look/);
    expect(() => reviewRow(db, id, 2, { action: 'ok' })).toThrow(/Fill in first: no phone number/);
    reviewRow(db, id, 2, { action: 'ok', edits: { phone: '(260) 555-0186' } });

    // Mixed order: the scan is a different lead type, chosen by page.
    expect(setRowsType(db, id, { from: 2, to: 2 }, 'B').updated).toBe(1);
    v = getDraftView(db, id);
    expect(v.summary.by_type).toEqual(expect.arrayContaining([{ lead_type: 'D', count: 2 }, { lead_type: 'B', count: 1 }]));

    const r = commitDraft(db, c.importsDir, id, { name: 'Oct order' });
    expect(r.summary.accepted).toBe(3);
    const leads = db.prepare('SELECT * FROM lead ORDER BY source_page').all() as any[];
    expect(leads.map((l) => [l.source_page, l.county, l.county_source, l.lead_type, l.price_cents])).toEqual([
      [1, 'St. Joseph', 'page', 'D', 100],
      [2, 'Allen', 'zip', 'B', 700],
      [3, 'Elkhart', 'page', 'D', 100],
    ]);
    expect(leads[2]).toMatchObject({ phone_e164: '+15745550112', source_lead_id: '900000002' });
    expect(db.prepare('SELECT pos, e164, label FROM lead_other_phone WHERE lead_id = ? ORDER BY pos').all(leads[2].id)).toEqual([
      { pos: 1, e164: '+15745550113', label: 'Alternate' },
      { pos: 2, e164: '+15745550111', label: 'Called in from' },
    ]);
    expect(leads[0]).toMatchObject({ first_name: 'Alex', last_name: 'Sampleperson', callin_at: '2026-07-15T15:31:00.000Z' });
    const batch = db.prepare('SELECT * FROM import_batch').get() as any;
    expect(batch.cost_total_cents).toBe(900); // 2 D leads + 1 B lead
    // Enough is kept to rebuild a spreadsheet later: what was read, by what, and what you changed.
    const raw = JSON.parse((db.prepare('SELECT raw_json FROM import_row WHERE row_number = 2').get() as any).raw_json);
    expect(raw).toMatchObject({ __page: '2', __extractor: 'ai:fake:test', __prompt_version: 'lead-page-v7', __edited: '{"phone":"(260) 555-0186"}' });
    expect(fs.readdirSync(c.importsDir).some((f) => f.endsWith('IN_574_1-4.pdf'))).toBe(true);
    expect(listDrafts(db)).toEqual([]);
  });

  it('keeps every number the AI reads off a page, with its label, and the review form edits them as one list', async () => {
    // A call-center printout or a letter with Home / Cell / Other boxes: more numbers than the call-in notice has.
    const many: PageReader = {
      name: 'ai:fake:many',
      async read() {
        const r = await fakeReader().read(new Uint8Array());
        r.answer.layout = 'crm_notes';
        r.answer.fields.phone = '(574) 485-6267';
        r.answer.other_phones = [
          { number: '(574) 344-8767', label: '' },
          { number: '(574) 258-9934', label: 'Cell' },
          { number: '(574) 485-6267', label: '' }, // the main number again
          { number: '(574) 383-0790', label: 'Other' },
          { number: '(574) 344-8767', label: 'Home' }, // listed twice
        ];
        r.answer.uncertain = [];
        return { ...r, extractor: 'ai:fake:many' };
      },
    };
    const { c, db, id } = await setup(['scan', FAKE[1]!], many);
    const v = getDraftView(db, id);
    expect(v.rows[0]!.fields.other_phones).toBe('(574) 344-8767\nCell: (574) 258-9934\nOther: (574) 383-0790');
    // The typed call-in page's Alternate and Called in From numbers come as the same list.
    expect(v.rows[1]!.fields).toMatchObject({ phone: '(574) 555-0112', other_phones: 'Alternate: (574) 555-0113\nCalled in from: (574) 555-0111' });
    expect(v.rows[1]!.fields.phone2).toBeUndefined();
    // Taking a number off the list in review takes it off for good.
    reviewRow(db, id, 2, { action: 'save', edits: { other_phones: 'Called in from: (574) 555-0111' } });
    expect(getDraftView(db, id).rows[1]!.fields.other_phones).toBe('Called in from: (574) 555-0111');

    commitDraft(db, c.importsDir, id, { name: 'Many numbers' });
    const nums = (page: number) =>
      db.prepare('SELECT o.e164, o.label FROM lead_other_phone o JOIN lead l ON l.id = o.lead_id WHERE l.source_page = ? ORDER BY o.pos').all(page);
    expect(nums(1)).toEqual([
      { e164: '+15743448767', label: null },
      { e164: '+15742589934', label: 'Cell' },
      { e164: '+15743830790', label: 'Other' },
    ]);
    expect(nums(2)).toEqual([{ e164: '+15745550111', label: 'Called in from' }]);
  });

  it('keeps the code word, beneficiary, co-borrower and the lead\'s comments from a telemarketing page', async () => {
    const tele: PageReader = {
      name: 'ai:fake:tele',
      async read() {
        const r = await fakeReader().read(new Uint8Array());
        r.answer.layout = 'other';
        Object.assign(r.answer.fields, {
          full_name: 'STEVEN BROWN', coborrower: 'DENISE BROWN', coborrower_age: '53', phone: '(614) 555-0175', email: 'null',
          passphrase: 'GREEN', comments: 'how much', callin_date: '11/14/25', source_lead_id: '900000075', county: null,
        });
        r.answer.details = [{ label: 'Beneficiary', value: 'HUSBAND' }, { label: 'Record Date', value: '11/07/25' }, { label: 'Email', value: 'null' }];
        r.answer.uncertain = [];
        return { ...r, extractor: 'ai:fake:tele' };
      },
    };
    const { c, db, id } = await setup(['scan'], tele);
    const row = getDraftView(db, id).rows[0]!;
    expect(row.review).toBe('auto');
    expect(row.fields.email).toBeUndefined();
    commitDraft(db, c.importsDir, id, { name: 'Telemarketing' });
    const l = db.prepare('SELECT * FROM lead').get() as any;
    expect(l).toMatchObject({ first_name: 'Steven', last_name: 'Brown', coborrower_name: 'Denise Brown', coborrower_age: 53, coborrower_signal: 'yes', email: null });
    expect(l.callin_at.slice(0, 10)).toBe('2025-11-14');
    expect(JSON.parse(l.extra_json)).toMatchObject({ Beneficiary: 'HUSBAND', 'Record Date': '11/07/25', Passphrase: 'GREEN' });
    expect(JSON.parse(l.extra_json).Email).toBeUndefined();
    expect(db.prepare('SELECT body FROM note WHERE lead_id = ?').all(l.id)).toEqual([{ body: 'how much' }]);
  });

  it('a page with no main number calls the first of its other numbers', async () => {
    const noMain: PageReader = {
      name: 'ai:fake:nomain',
      async read() {
        const r = await fakeReader().read(new Uint8Array());
        r.answer.other_phones = [{ number: '260-555-0186', label: 'Cell' }, { number: '260-555-0190', label: 'Other' }];
        r.answer.uncertain = [];
        return { ...r, extractor: 'ai:fake:nomain' };
      },
    };
    const { db, id } = await setup(['scan'], noMain);
    const row = getDraftView(db, id).rows[0]!;
    expect(row.fields).toMatchObject({ phone: '260-555-0186', other_phones: 'Other: 260-555-0190' });
    expect(row.review).toBe('auto');
  });

  it('a scan the AI read cleanly goes straight in; a blank field the page does not have is only a note', async () => {
    const clean: PageReader = {
      name: 'ai:fake:clean',
      async read() {
        const r = await fakeReader().read(new Uint8Array());
        r.answer.fields.phone = '260-555-0186';
        // Models list blank fields too, even when the page has no such field (a mailer card has no county).
        r.answer.uncertain = [
          { field: 'county', best_reading: null, reason: 'not on the page' },
          { field: 'callin_date', best_reading: null, reason: 'not on the page' },
        ];
        return { ...r, extractor: 'ai:fake:clean' };
      },
    };
    const { db, id } = await setup([FAKE[0]!, 'scan'], clean);
    const scan = getDraftView(db, id).rows[1]!;
    expect(scan.review).toBe('auto');
    expect(scan.issues.filter((i) => i.blocking)).toEqual([]);
    expect(scan.issues.find((i) => i.field === 'county')!.message).toMatch(/not on the page/);

    // A field it read but isn't sure of still holds the lead.
    const unsure: PageReader = {
      name: 'ai:fake:unsure',
      async read() {
        const r = await clean.read(new Uint8Array());
        r.answer.uncertain = [{ field: 'address', best_reading: '2505 Sample Dr', reason: 'smudged' }];
        return r;
      },
    };
    const u = await setup(['scan'], unsure);
    expect(getDraftView(u.db, u.id).rows[0]!.review).toBe('needs_review');
  });

  it('a scan the AI cannot read, or with no AI set up, is left for you to type in; discard removes it', async () => {
    const failing: PageReader = { name: 'ai:fail', read: async () => { throw new AiError('no network'); } };
    const { c, db, id } = await setup([FAKE[0]!, 'scan'], failing);
    let v = getDraftView(db, id);
    expect(v.progress).toMatchObject({ ai_failed: 1 });
    expect(v.rows[1]!.issues[0]!.message).toMatch(/couldn't read this page \(no network\)/);
    reviewRow(db, id, 2, { action: 'discard' });
    const r = commitDraft(db, c.importsDir, id, { name: 'x' });
    expect(r.summary).toMatchObject({ accepted: 1, discarded: 1 });
    const row = db.prepare('SELECT status, errors_json FROM import_row WHERE row_number = 2').get() as any;
    expect(row.status).toBe('rejected');
    expect(row.errors_json).toMatch(/discarded by you/);

    const off = await setup(['scan'], null);
    expect(getDraftView(off.db, off.id).rows[0]!.issues[0]!.message).toMatch(/no AI reader is set up/);
  });

  it('when Claude Code is signed out, it is asked once (per worker) and every scan says how to sign in again', async () => {
    let calls = 0;
    const signedOut: PageReader = { name: 'ai:fail', read: async () => { calls++; throw new AiSignInError('Claude Code is signed out'); } };
    const { db, id, worker } = await setup([FAKE[0]!, 'scan', 'scan', 'scan', 'scan', 'scan'], signedOut);
    const v = getDraftView(db, id);
    expect(calls).toBeLessThanOrEqual(worker.concurrency);
    expect(v.progress).toMatchObject({ ai_failed: 5 });
    for (const r of v.rows.slice(1)) expect(r.issues[0]!.message).toMatch(/signed out.*Try those pages again/);
    expect(v.rows[0]!.issues.filter((i) => i.blocking)).toEqual([]);
  });

  it('"IN 46619" in the State field is split into State and ZIP, and a missing state is blamed on the state, not the county', async () => {
    const { db, id } = await setup([FAKE[0]!]);
    // As if a reader had put the ZIP into State.
    const r1 = reviewRow(db, id, 1, { action: 'save', edits: { state: 'IN 46619', zip: '' } });
    expect(r1.issues.filter((i) => i.blocking)).toEqual([]);
    const r2 = reviewRow(db, id, 1, { action: 'save', edits: { state: 'XX', zip: '' } });
    const blocking = r2.issues.filter((i) => i.blocking);
    expect(blocking).toEqual([expect.objectContaining({ field: 'state' })]);
    expect(blocking[0]!.message).toMatch(/"XX" isn't a state/);
    expect(blocking[0]!.message).toMatch(/St Joseph|ST JOSEPH/i);
  });

  it('a page whose county is not a real county must be fixed before OK', async () => {
    const { db, id } = await setup([{ ...FAKE[0]!, county: 'ST JOSEP' }]);
    const v = getDraftView(db, id);
    expect(v.rows[0]!.review).toBe('needs_review');
    expect(v.rows[0]!.issues[0]!.message).toMatch(/isn't a county in IN/);
    expect(() => reviewRow(db, id, 1, { action: 'ok' })).toThrow(/Fill in first/);
    expect(reviewRow(db, id, 1, { action: 'ok', edits: { county: 'St Joseph' } }).review).toBe('ok');
  });

  it('keeps the draft through a restart and carries on reading; delete removes it and its file', async () => {
    const { c, db } = tempDb();
    const bytes = Buffer.from(await makeLeadPdf([FAKE[0]!, 'scan']));
    const { id } = createPdfDraft(db, c.importsDir, { fileName: 'a.pdf', bytes });
    // "Restart": a new worker finds the unfinished draft.
    const worker = new DraftWorker(db, Secrets.inDataDir(c.dataDir));
    worker.readerOverride = fakeReader();
    worker.resumeAll();
    await new Promise((r) => setTimeout(r, 50));
    while (worker.isRunning(id)) await new Promise((r) => setTimeout(r, 20));
    expect(getDraftView(db, id).status).toBe('review');
    const file = (db.prepare('SELECT file_path FROM import_draft WHERE id = ?').get(id) as any).file_path;
    expect(fs.existsSync(file)).toBe(true);
    deleteDraft(db, id);
    expect(fs.existsSync(file)).toBe(false);
    expect(() => getDraftView(db, id)).toThrow(/not found/);
  });

  it('leaves out the pages you were told to, even one still being read, and puts them back', async () => {
    const { c, db } = tempDb();
    const worker = new DraftWorker(db, Secrets.inDataDir(c.dataDir));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const reader = fakeReader();
    worker.readerOverride = { name: reader.name, read: async (p) => { await gate; return reader.read(p); } };
    const bytes = Buffer.from(await makeLeadPdf([FAKE[0]!, 'scan', FAKE[1]!]));
    const { id } = createPdfDraft(db, c.importsDir, { fileName: 'upline.pdf', bytes });
    const running = worker.run(id);
    while (getDraftView(db, id).rows[1]?.extractor !== 'pending') await new Promise((r) => setTimeout(r, 10));
    // "Leave out 2": the scan is still with the AI.
    expect(leaveOutRows(db, id, { leads: [2] }, true).updated).toBe(1);
    release();
    await running;
    let v = getDraftView(db, id);
    expect(v.rows.map((r) => [r.lead_number, r.extractor, r.review])).toEqual([[1, 'text', 'auto'], [2, 'ai:fake:test', 'discarded'], [3, 'text', 'auto']]);
    expect(() => leaveOutRows(db, id, { leads: [3, 40] }, true)).toThrow(/no page 40 \(it has 3\)\. Nothing was left out/);
    expect(getDraftView(db, id).rows[2]!.review).toBe('auto'); // nothing was left out
    // Put back: the scan needs its look again.
    expect(leaveOutRows(db, id, { rows: [2] }, false).updated).toBe(1);
    expect(getDraftView(db, id).rows[1]!.review).toBe('needs_review');
    leaveOutRows(db, id, { leads: [2, 3] }, true);
    v = getDraftView(db, id);
    expect(v.summary).toMatchObject({ accepted: 1, discarded: 2 });
    const r = commitDraft(db, c.importsDir, id, { name: 'Upline' });
    expect(r.summary).toMatchObject({ accepted: 1, discarded: 2 });
    expect(db.prepare('SELECT source_page FROM lead').all()).toEqual([{ source_page: 1 }]);
    expect(() => leaveOutRows(db, id, { leads: [1] }, true)).toThrow(/already finished/);
  });
});

describe('spreadsheet drafts and the Status column', () => {
  const headers = ['Status', 'Lead ID', 'Name', 'Phone', 'Address', 'City', 'Zip'];
  const row = (n: number, cells: string[]) => ({ rowNumber: n, cells: Object.fromEntries(headers.map((h, i) => [h, cells[i] ?? ''])) });
  const sheet: ParsedSheet = {
    name: 'Leads',
    headerRow: 1,
    headers,
    rows: [
      row(2, ['dialed', '900000011', 'Pat One', '(574) 555-0201', '1 A St', 'South Bend', '46619']),
      row(3, ['sold', '900000012', 'Pat Two', '(574) 555-0202', '2 A St', 'South Bend', '46619']),
      row(4, ['appt set', '900000013', 'Pat Three', '(574) 555-0203', '3 A St', 'South Bend', '46619']),
      row(5, ['reschedule', '900000014', 'Pat Four', '(574) 555-0204', '4 A St', 'Elkhart', '46514']),
      row(6, ['picked up', '', '', '', '', '', '']), // blanked out: taken off the call list
      row(7, ['', '900000016', 'Pat Six', '', '6 A St', 'Elkhart', '46514']), // phone missing: needs a look
    ],
  } as ParsedSheet;
  const mapping = { status: 'Status', source_lead_id: 'Lead ID', full_name: 'Name', phone: 'Phone', address: 'Address', city: 'City', zip: 'Zip' };

  it('a failed commit imports nothing, so trying again does not import twice', () => {
    const { c, db } = tempDb();
    const { id } = createSheetDraft(db, c.importsDir, { fileName: 'leads.xlsx', sha256: 'abc', bytes: Buffer.from('x'), fileModified: null }, sheet, mapping);
    reviewRow(db, id, 7, { action: 'ok', edits: { phone: '574-555-0206' } });
    // Keeping a copy of the file fails (here: the folder is missing).
    expect(() => commitDraft(db, path.join(c.importsDir, 'missing'), id, { name: 'Sept sheet' })).toThrow();
    expect(db.prepare('SELECT COUNT(*) n FROM import_batch').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) n FROM lead').get()).toEqual({ n: 0 });
    expect(getDraftView(db, id).status).not.toBe('committed');
    commitDraft(db, c.importsDir, id, { name: 'Sept sheet' });
    expect(db.prepare('SELECT COUNT(*) n FROM import_batch').get()).toEqual({ n: 1 });
    expect(getDraftView(db, id).status).toBe('committed');
  });

  it('discards blanked-out rows, asks about incomplete ones, and turns statuses into undated history', () => {
    const { c, db } = tempDb();
    const { id } = createSheetDraft(db, c.importsDir, { fileName: 'leads.xlsx', sha256: 'abc', bytes: Buffer.from('x'), fileModified: '2026-09-30T18:00:00.000Z' }, sheet, mapping);
    const v = getDraftView(db, id);
    expect(v.rows.map((r) => r.review)).toEqual(['auto', 'auto', 'auto', 'auto', 'discarded', 'needs_review']);
    expect(v.rows[4]!.notes).toMatch(/Only a status was left/);
    expect(v.rows[0]!.raw).toMatchObject({ Name: 'Pat One' }); // the original cells, for the review window
    reviewRow(db, id, 7, { action: 'ok', edits: { phone: '574-555-0206' } });
    commitDraft(db, c.importsDir, id, { name: 'Sept sheet' });

    const calls = db.prepare('SELECT history_source, time_known, requested_at FROM call').all() as any[];
    expect(calls).toHaveLength(4);
    expect(calls.every((x) => x.history_source === 'sheet' && x.time_known === 0 && x.requested_at === '2026-09-30T18:00:00.000Z')).toBe(true);
    const st = Object.fromEntries(
      (db.prepare('SELECT l.first_name || l.last_name n, s.status, s.next_due_at, s.attempts_total FROM lead l JOIN lead_state s ON s.lead_id = l.id').all() as any[]).map((r) => [r.n, r]),
    );
    expect(st.PatOne).toMatchObject({ status: 'retry', next_due_at: null, attempts_total: 1 }); // not held back by the retry gap
    expect(st.PatTwo).toMatchObject({ status: 'appointment_set', next_due_at: null }); // an old "sold" counts as booked
    expect(st.PatThree).toMatchObject({ status: 'appointment_set', next_due_at: null });
    expect(st.PatFour).toMatchObject({ status: 'callback', next_due_at: null });
    expect(st.PatSix).toMatchObject({ status: 'new' });

    expect(dueLeads(db).map((l) => [l.name, l.status, l.next_due_at])).toEqual([
      ['Pat Four', 'callback', null], // a callback from a sheet has no time: due now
      ['Pat One', 'retry', null],
      ['Pat Six', 'new', null],
    ]); // appointments set are not called again
    expect(db.prepare('SELECT count(*) n FROM appointment').get()).toEqual({ n: 0 }); // appointments live in Unitrust
  });

  it('numbers leads from 1 in sheet order, so "leave out 1 and 6" leaves out those leads', () => {
    const { c, db } = tempDb();
    const { id } = createSheetDraft(db, c.importsDir, { fileName: 'leads.xlsx', sha256: 'abe', bytes: Buffer.from('x') }, sheet, mapping);
    let v = getDraftView(db, id);
    expect(v.rows.map((r) => [r.lead_number, r.row_number])).toEqual([[1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7]]);
    expect(leaveOutRows(db, id, { leads: [1, 6] }, true).updated).toBe(2);
    v = getDraftView(db, id);
    expect(v.rows.filter((r) => r.review === 'discarded').map((r) => r.row_number)).toEqual([2, 6, 7]);
    // Lead 6 needed a look; left out, it no longer holds up the import.
    expect(v.needs_review).toBe(0);
    expect(leaveOutRows(db, id, { leads: [1] }, true).updated).toBe(0);
    const r = commitDraft(db, c.importsDir, id, { name: 'Sheet' });
    expect(r.summary.accepted).toBe(3);
    expect((db.prepare('SELECT full_name_raw n FROM lead l JOIN import_row r ON r.id = l.import_row_id ORDER BY r.row_number').all() as { n: string }[]).map((l) => l.n)).toEqual([
      'Pat Two', 'Pat Three', 'Pat Four',
    ]);
  });

  it('calling can be limited to counties, or to area codes linked to counties (never the lead\'s own area code)', () => {
    const { c, db } = tempDb();
    const { id } = createSheetDraft(db, c.importsDir, { fileName: 'l.xlsx', sha256: 'abd', bytes: Buffer.from('x') }, sheet, mapping);
    reviewRow(db, id, 7, { action: 'ok', edits: { phone: '312-555-0206' } }); // Elkhart lead with a Chicago number
    commitDraft(db, c.importsDir, id, { name: 's' });
    const names = (o: Parameters<typeof dueLeads>[1]) => dueLeads(db, o).map((l) => l.name);
    expect(names({ counties: ['IN|ELKHART'] })).toEqual(['Pat Four', 'Pat Six']);
    db.prepare("INSERT INTO county_area_code VALUES ('IN|ELKHART', '574', 'x'), ('IN|ST JOSEPH', '574', 'x')").run();
    expect(names({ areaCodes: ['574'] })).toEqual(['Pat Four', 'Pat One', 'Pat Six']);
    expect(names({ areaCodes: ['312'] })).toEqual([]);
  });
});

describe('migration 003', () => {
  it('upgrades a database that already has appointments', () => {
    const c = tempConfig();
    const old = path.join(c.dataDir, 'old-migrations');
    fs.mkdirSync(old);
    const src = path.resolve('src/server/db/migrations');
    for (const f of ['001_init.sql', '002_outcome_codes.sql']) fs.copyFileSync(path.join(src, f), path.join(old, f));
    const d = new Database(c.dbFile);
    d.pragma('foreign_keys = ON');
    migrate(d, old);
    const now = new Date().toISOString();
    const b = uuidv7(), r = uuidv7(), l = uuidv7();
    d.prepare("INSERT INTO import_batch (id, name, source, file_name, file_sha256, imported_at, column_mapping_json) VALUES (?, 'b', 'x', 'f', 's', ?, '{}')").run(b, now);
    d.prepare("INSERT INTO import_row (id, batch_id, row_number, raw_json, row_fingerprint, status) VALUES (?, ?, 1, '{}', 'fp', 'accepted')").run(r, b);
    d.prepare("INSERT INTO lead (id, batch_id, import_row_id, first_name, phone_valid, coborrower_signal, created_at) VALUES (?, ?, ?, 'A', 0, 'unknown', ?)").run(l, b, r, now);
    d.prepare("INSERT INTO appointment (id, lead_id, scheduled_for, recorded_via, created_at) VALUES ('ap1', ?, ?, 'manual', ?)").run(l, now, now);
    migrate(d, src);
    expect(d.prepare('SELECT id, scheduled_for FROM appointment').all()).toEqual([{ id: 'ap1', scheduled_for: now }]);
    expect(d.pragma('foreign_key_check')).toEqual([]);
    d.close();
  });
});

describe('API keys', () => {
  it('are kept in a 0600 file and never returned', () => {
    const c = tempConfig();
    const s = Secrets.inDataDir(c.dataDir);
    s.set('anthropic_api_key', 'sk-ant-test-123');
    const f = path.join(c.dataDir, 'secrets.json');
    // Windows has no Unix file modes; the file is private through the user's folder permissions there.
    if (process.platform !== 'win32') expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(s.present()).toEqual({ anthropic_api_key: true, openai_api_key: false });
    s.set('anthropic_api_key', null);
    expect(s.get('anthropic_api_key')).toBeNull();
  });
});
