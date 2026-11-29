import { describe, it, expect } from 'vitest';
import { tempDb, sampleCsv } from '../helpers.js';
import { parseSpreadsheet } from '../../src/server/domain/spreadsheet.js';
import { suggestMapping } from '../../src/server/domain/mapping.js';
import { commitImport } from '../../src/server/domain/importer.js';
import { addTypedLead, getLeadDetail } from '../../src/server/domain/leads.js';
import { callableIds } from '../../src/server/domain/callable.js';
import { logManualCall } from '../../src/server/domain/calls.js';
import { uuidv7 } from '../../src/server/ids.js';

describe('a blank lead from a number someone called from', () => {
  it('makes a lead with just the number, in one Typed in batch, that can be called', () => {
    const { c, db } = tempDb();
    const a = addTypedLead(db, '(317) 555-0177');
    expect(a.created).toBe(true);
    const lead = db.prepare('SELECT first_name, last_name, phone_e164, phone_valid FROM lead WHERE id = ?').get(a.id);
    expect(lead).toEqual({ first_name: null, last_name: null, phone_e164: '+13175550177', phone_valid: 1 });
    expect(callableIds(db, [a.id]).has(a.id)).toBe(true);
    expect(getLeadDetail(db, c.importsDir, a.id).state.status).toBe('new');

    const b = addTypedLead(db, '614-555-0188');
    const batches = db.prepare("SELECT b.name, count(l.id) n FROM import_batch b JOIN lead l ON l.batch_id = b.id WHERE b.source = 'typed_in' GROUP BY b.id").all();
    expect(batches).toEqual([{ name: 'Typed in', n: 2 }]);
    expect(db.prepare("SELECT action FROM audit_log WHERE table_name = 'lead' AND row_id = ?").all(b.id)).toEqual([{ action: 'typed_in' }]);

    // A call saves on it like any lead.
    logManualCall(db, { lead_id: a.id, idempotency_key: uuidv7(), outcome_code: 'no_answer' });
    expect(getLeadDetail(db, c.importsDir, a.id).state.attempts_total).toBe(1);
  });

  it('opens the lead that already has the number instead of making another', async () => {
    const { db } = tempDb();
    const parsed = await parseSpreadsheet(sampleCsv(), 'a.csv');
    const sheet = parsed.sheets[0]!;
    commitImport(db, parsed, sheet, suggestMapping(sheet.headers), { name: 'b1' });
    const jane = db.prepare("SELECT id, phone_e164 FROM lead WHERE first_name = 'Jane'").get() as { id: string; phone_e164: string };
    expect(addTypedLead(db, jane.phone_e164)).toEqual({ id: jane.id, created: false });
    const again = addTypedLead(db, '317 555 0177');
    expect(addTypedLead(db, '+1 317-555-0177')).toEqual({ id: again.id, created: false });
  });

  it('refuses a number that is not a whole US number', () => {
    const { db } = tempDb();
    expect(() => addTypedLead(db, '555-01')).toThrow('that number is not 10 digits');
    expect(db.prepare('SELECT count(*) n FROM lead').get()).toEqual({ n: 0 });
  });
});
