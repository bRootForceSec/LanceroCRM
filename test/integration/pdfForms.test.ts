import { beforeAll, describe, it, expect } from 'vitest';
import { tempDb } from '../helpers.js';
import {
  makeTextPdf, TELE_MORTGAGE, TELE_FINAL_EXPENSE, ONLINE_TEMPLATE, LETTER_TEMPLATE, CALL_CENTER, CALL_CENTER_SINGLE,
} from '../pdfFixtures.js';
import { readPdfText } from '../../src/server/domain/pdfReader.js';
import { createPdfDraft, DraftWorker, getDraftView, commitDraft } from '../../src/server/domain/drafts.js';
import { Secrets } from '../../src/server/ai/settings.js';
import { ageOn } from '../../src/shared/age.js';

// pdf.js loads on first use (pdfReader.ts). Load it before the tests, so a slow first load (Windows CI) doesn't
// count against the first test's time limit.
beforeAll(() => import('pdfjs-dist/legacy/build/pdf.mjs'), 120_000);

// The typed layouts that aren't the call-in notice are read from their text, without the AI.

describe('typed lead pages other than the call-in notice', () => {
  it('reads both Telemarketing Call Center pages', async () => {
    const [mtg, fe] = await readPdfText(await makeTextPdf([TELE_MORTGAGE, TELE_FINAL_EXPENSE]));
    expect(mtg!.kind).toBe('text');
    expect(mtg!.fields).toEqual({
      source_lead_id: '900000301', callin_date: '11/14/25', full_name: 'DALE EXAMPLETON', address: '2215 SAMPLE TRL',
      city: 'LONDON', state: 'OH', zip: '43140', age: '62', coborrower_name: 'DANA EXAMPLETON', coborrower_age: '53',
      phone: '(614) 555-0175', lender: 'VILLAGE TEST AND INVESTMENT', loan_amount: '$397,580', passphrase: 'GREEN',
    });
    expect(mtg!.extra).toEqual({ 'Page type': 'Telemarketing, mortgage protection', 'Record date': '11/07/25', Beneficiary: 'HUSBAND' });

    expect(fe!.kind).toBe('text');
    expect(fe!.fields).toEqual({
      callin_date: '12/11/25', full_name: 'Fern Sampleby', address: '3926 Test Ave', city: 'Toledo', state: 'OH', zip: '43612',
      age: '63', phone: '(419) 555-0181', passphrase: 'RED',
    });
    expect(fe!.extra).toEqual({
      'Page type': 'Telemarketing, final expense', 'Coverage amount': '20000', 'Self or spouse coverage': 'SELF', Beneficiary: 'DAUGHTER',
    });
  });

  it('reads the Online and Letter Lead Templates: both columns, the requested changes and the comments', async () => {
    const [online, letter] = await readPdfText(await makeTextPdf([ONLINE_TEMPLATE, LETTER_TEMPLATE]));
    expect(online!.kind).toBe('text');
    expect(online!.fields).toEqual({
      full_name: 'Morgan Q Testcase & Riley Testcase', address: '456 Example Ave', city: 'Springfield', state: 'OH',
      zip: '45503-4158', county: 'Clark', lender: 'Veterans Sample Home Loans', loan_amount: '$142,090',
      dob: '12/27/1959', email: 'morgan@example.com', tobacco: 'No', coborrower_dob: '2/23/1961', coborrower_gender: 'F',
      phone: '9375550142', other_phones: 'Work/Cell: 9375550199',
      // Only what differs from the printed values is a requested change; the printed values stay.
      note: 'how much\nRequested changes: Name: morgan quinn testcase sr',
    });
    expect(online!.extra).toMatchObject({
      'Page type': 'Online lead template', 'Record date': '05/06/2025', Gender: 'Male', 'Contact person': 'Morgan Testcase',
      Height: '5 ft 10 in', Weight: '175', 'Co-borrower height': '5 ft 6 in', 'Co-borrower weight': '140', 'Co-borrower smoker': 'No',
    });
    // Best time to call and Call At are left out.
    expect(JSON.stringify(online)).not.toMatch(/Morning|Cell\/Work/);

    expect(letter!.kind).toBe('text');
    expect(letter!.fields).toEqual({
      full_name: 'Wes H Fakeman', address: '1209 E 5th St', city: 'Muncie', state: 'IN', zip: '47302-3508', county: 'Delaware',
      lender: 'Member Test Mortgage', loan_amount: '$106,400', age: '57', tobacco: 'N', coborrower_gender: 'F',
      // Answers in the co-borrower column but no second name: there is a co-borrower, name not given.
      coborrower: 'Yes', phone: '(765) 555-0148',
    });
    expect(letter!.extra).toMatchObject({ 'Page type': 'Letter lead template', Height: '5 ft 10 in', Weight: '265', 'Co-borrower smoker': 'N' });
  });

  it('reads call-center printouts: every number, the Mortgage ID in the list, and the agent\'s notes', async () => {
    const [cc, single] = await readPdfText(await makeTextPdf([CALL_CENTER, CALL_CENTER_SINGLE]));
    expect(cc!.kind).toBe('text');
    expect(cc!.fields).toEqual({
      full_name: 'RONNIE SAMPLEMAN', address: '12421 E TEST ROAD 125 S', city: 'SELMA', state: 'IN', zip: '47383',
      source_lead_id: '900000401', callin_date: '2026-01-14 07:59:48', passphrase: '12421', lender: 'FEDERAL TEST SVGS BANK',
      loan_amount: '189000', age: '71', tobacco: 'Yes', coborrower_name: 'KAREN', coborrower_age: '67',
      phone: '(765) 555-0182', other_phones: '(765) 555-0127',
      // The call log lines are left out; what else the agent typed is kept.
      note: 'SPOKE WITH KAREN. SHE AND RONNIE WOULD USE EACH OTHER AS BENEFICIARIES.\nCALL AFTER 5, WORKS DAYS',
    });
    expect(cc!.extra).toEqual({ 'Page type': 'Call-center printout', Beneficiary: 'Each other', 'Co-borrower tobacco': 'No' });

    expect(single!.fields).toEqual({
      full_name: 'JADEN EXAMPLEFORD', address: '629 S 23RD ST', city: 'SOUTH BEND', state: 'IN', zip: '46615',
      callin_date: '2025-09-15 05:57:25', passphrase: 'COBALT', lender: 'SAMPLE MORTGAGE CO INC', loan_amount: '201286',
      age: '23', tobacco: 'No', phone: '(574) 555-0131',
    });
    expect(single!.extra).toEqual({ 'Page type': 'Call-center printout', Beneficiary: 'MOTHER' });
  });

  it('imports them without the AI, with the co-borrower, every number and the notes on the lead', async () => {
    const { c, db } = tempDb();
    const worker = new DraftWorker(db, Secrets.inDataDir(c.dataDir));
    worker.readerOverride = null; // no AI set up: these pages don't need it
    const bytes = Buffer.from(await makeTextPdf([CALL_CENTER, TELE_MORTGAGE, ONLINE_TEMPLATE]));
    const { id } = createPdfDraft(db, c.importsDir, { fileName: 'mixed.pdf', bytes, fileModified: '2026-10-01T12:00:00.000Z' });
    await worker.run(id);
    const v = getDraftView(db, id);
    expect(v.progress).toMatchObject({ ai_total: 0 });
    expect(v.rows.map((r) => [r.extractor, r.review])).toEqual([['text', 'auto'], ['text', 'auto'], ['text', 'auto']]);
    commitDraft(db, c.importsDir, id, { name: 'Mixed' });

    const leads = db.prepare('SELECT * FROM lead ORDER BY source_page').all() as any[];
    expect(leads.map((l) => [l.first_name, l.last_name, l.coborrower_name, l.coborrower_age, l.coborrower_signal])).toEqual([
      ['Ronnie', 'Sampleman', 'Karen', 67, 'yes'],
      ['Dale', 'Exampleton', 'Dana Exampleton', 53, 'yes'],
      ['Morgan Q', 'Testcase', 'Riley Testcase', ageOn('1961-02-23'), 'yes'], // age from the birth date
    ]);
    expect(leads[0]).toMatchObject({ phone_e164: '+17655550182', source_lead_id: '900000401', age: 71, loan_amount_cents: 18900000 });
    expect(db.prepare('SELECT e164, label FROM lead_other_phone WHERE lead_id = ? ORDER BY pos').all(leads[0].id)).toEqual([
      { e164: '+17655550127', label: null },
    ]);
    expect(JSON.parse(leads[0].extra_json)).toMatchObject({ Passphrase: '12421', Beneficiary: 'Each other' });
    expect(leads[1].callin_at.slice(0, 10)).toBe('2025-11-14');
    expect(leads[2]).toMatchObject({ coborrower_dob: '1961-02-23', coborrower_gender: 'Female', email: 'morgan@example.com' });
    expect(db.prepare('SELECT e164, label FROM lead_other_phone WHERE lead_id = ?').all(leads[2].id)).toEqual([{ e164: '+19375550199', label: 'Work/Cell' }]);
    expect((db.prepare('SELECT body FROM note WHERE lead_id = ?').get(leads[2].id) as any).body).toMatch(/Requested changes: Name: morgan quinn testcase sr/);
  });
});
