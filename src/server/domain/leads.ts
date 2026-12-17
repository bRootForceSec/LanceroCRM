import { recordingsForLead } from './recordings.js';
import { callsInForLead } from './callsIn.js';
import type { DB } from '../db/connection.js';
import { nowIso, uuidv7 } from '../ids.js';
import { DomainError } from '../core/errors.js';
import { audit } from '../core/audit.js';
import { CURRENT_NOTE } from '../db/sql.js';
import { leadFilterWhere, leadOrderSql, onCallList, sortFieldOrder, type LeadFilter } from './callList.js';
import { LEAD_PAGE_SIZES } from '../../shared/leadFilter.js';
import { batchPdf } from './pageTurn.js';
import { otherPhones } from './leadPhones.js';
import { currentAppointment } from './appointments.js';
import { leadEvents, leadTags, neverDialOf } from './tags.js';
import { callableIds, callableSql } from './callable.js';
import { leadStatuses, statusFlags } from './statuses.js';
import { buttonsHiddenFor } from './buttons.js';
import { leadCustomValues } from './customFields.js';
import { normalizeUsPhone } from './normalize.js';
import { rebuildLeadState } from './leadState.js';
import { rowFingerprint, type LeadDraft } from './importer.js';

// Reading leads for the Leads page and the lead view, and resolving "same person?" links.

/**
 * One page of the leads matching the filter (in the order picked, most recently called first by default, or by the
 * sort field), the total, and which are on the call list. `page` counts from 1; past the last page gives the last page.
 */
export function listLeads(db: DB, f: LeadFilter, paging: { page?: number; per_page?: number } = {}) {
  const w = leadFilterWhere(db, f);
  const o = sortFieldOrder(f);
  const total = (db.prepare(`SELECT COUNT(*) n FROM lead l JOIN lead_state s ON s.lead_id = l.id WHERE ${w.sql}`).get(w.params) as { n: number }).n;
  const perPage = paging.per_page ?? LEAD_PAGE_SIZES[LEAD_PAGE_SIZES.length - 1]!;
  const page = Math.max(1, Math.min(paging.page ?? 1, Math.ceil(total / perPage) || 1));
  const flags = statusFlags(db);
  const rows = db
    .prepare(
      `SELECT l.id, l.first_name, l.last_name, l.phone_e164, l.state, l.city, l.county, l.lead_type, l.callin_at, b.name batch_name, s.status, s.attempts_total,
              s.last_call_at, s.last_outcome_code, s.next_due_at, s.appt_result,
              CASE WHEN ${callableSql(db)} THEN 1 ELSE 0 END callable,
              ${flags ? `${flags.sql} status_flags,` : ''}
              ${f.sort_field ? '(SELECT sv.value FROM lead_field_value sv WHERE sv.lead_id = l.id AND sv.field_id = @lf_sort) sort_value,' : ''}
              (SELECT json_group_array(t.name) FROM (SELECT t.name FROM lead_tag x JOIN tag t ON t.id = x.tag_id WHERE x.lead_id = l.id ORDER BY t.name COLLATE NOCASE) t) tags_json
       FROM lead l JOIN lead_state s ON s.lead_id = l.id JOIN import_batch b ON b.id = l.batch_id
       WHERE ${w.sql}
       ORDER BY ${o.sql}${leadOrderSql(f.order ?? 'recent')} LIMIT @lp_limit OFFSET @lp_offset`,
    )
    .all({ ...w.params, ...o.params, lp_limit: perPage, lp_offset: (page - 1) * perPage }) as any[];
  const listed = onCallList(db, rows.map((r) => r.id));
  return {
    rows: rows.map(({ tags_json, status_flags, callable, ...r }) => ({ ...r, callable: callable === 1, tags: JSON.parse(tags_json) as string[], statuses: flags ? flags.badges(status_flags) : [], on_list: listed.has(r.id) })),
    total,
    page,
    per_page: perPage,
  };
}

/** The batch that leads you start yourself (from a number someone called from) go in. */
const TYPED_IN = 'typed_in';

/**
 * A lead with nothing but a phone number, for someone who called and isn't in the CRM yet: you fill in the rest as
 * you talk. A number a lead already has opens that lead instead (`created: false`). Its leads go in one batch, "Typed
 * in", made the first time.
 */
export function addTypedLead(db: DB, phone: string, now = nowIso()): { id: string; created: boolean } {
  const n = normalizeUsPhone(phone);
  if (!n.value) throw new DomainError(n.problem ? n.problem.replace(/^phone/, 'that number') : 'type the phone number');
  return db.transaction(() => {
    const had = db.prepare('SELECT lead_id FROM lead_number WHERE e164 = ? LIMIT 1').get(n.value) as { lead_id: string } | undefined;
    if (had) return { id: had.lead_id, created: false };
    let batch = (db.prepare('SELECT id FROM import_batch WHERE source = ? ORDER BY imported_at LIMIT 1').get(TYPED_IN) as { id: string } | undefined)?.id;
    if (!batch) {
      batch = uuidv7();
      db.prepare("INSERT INTO import_batch (id, name, source, imported_at, column_mapping_json, notes) VALUES (?, 'Typed in', ?, ?, '{}', ?)")
        .run(batch, TYPED_IN, now, 'Leads you started from a number someone called from.');
    }
    const rowNumber = ((db.prepare('SELECT max(row_number) n FROM import_row WHERE batch_id = ?').get(batch) as { n: number | null }).n ?? 0) + 1;
    const id = uuidv7();
    const rowId = uuidv7();
    const fp = rowFingerprint({ phone_e164: n.value } as LeadDraft);
    db.prepare("INSERT INTO import_row (id, batch_id, row_number, raw_json, row_fingerprint, status, lead_id) VALUES (?, ?, ?, ?, ?, 'accepted', ?)")
      .run(rowId, batch, rowNumber, JSON.stringify({ Phone: phone.trim() }), fp, id);
    db.prepare('INSERT INTO lead (id, batch_id, import_row_id, phone_raw, phone_e164, phone_valid, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
      .run(id, batch, rowId, phone.trim(), n.value, now);
    audit(db, 'lead', id, 'typed_in', null, { phone_e164: n.value }, now);
    rebuildLeadState(db, [id], now);
    return { id, created: true };
  })();
}

/** Whether a lead with this id is in the CRM. */
export function leadExists(db: DB, id: string): boolean {
  return !!db.prepare('SELECT 1 FROM lead WHERE id = ?').get(id);
}

/** Everything the lead view shows: the lead, its state, calls with their outcomes and events, notes, links and changes. */
export function getLeadDetail(db: DB, importsDir: string, id: string) {
  const lead = db.prepare('SELECT * FROM lead WHERE id = ?').get(id) as any;
  if (!lead) throw new DomainError('lead not found', 404);
  const calls = db
    .prepare(
      `SELECT c.*, n.label from_label FROM call c LEFT JOIN caller_number n ON n.id = c.from_number_id
       WHERE c.lead_id = ? ORDER BY c.requested_at DESC`,
    )
    .all(id) as any[];
  const outcomes = db
    .prepare(
      `SELECT o.*, oc.label, EXISTS (SELECT 1 FROM call_outcome s WHERE s.supersedes_id = o.id) superseded
       FROM call_outcome o JOIN outcome_code oc ON oc.code = o.outcome_code JOIN call c ON c.id = o.call_id
       WHERE c.lead_id = ? ORDER BY o.entered_at`,
    )
    .all(id) as any[];
  const events = db
    .prepare(
      `SELECT e.id, e.call_id, e.source, e.event_type, e.occurred_at, e.received_at FROM call_event e JOIN call c ON c.id = e.call_id
       WHERE c.lead_id = ? ORDER BY e.occurred_at`,
    )
    .all(id) as any[];
  const recordings = recordingsForLead(db, id);
  for (const c of calls) {
    c.recordings = recordings.get(c.id) ?? [];
    c.outcomes = outcomes.filter((o) => o.call_id === c.id);
    c.current_outcome = c.outcomes.filter((o: any) => !o.superseded).at(-1) ?? null;
    c.events = events.filter((e) => e.call_id === c.id);
  }
  const linked = db
    .prepare(
      `SELECT k.id link_id, k.status link_status, k.reason, l.id, l.first_name, l.last_name, b.name batch_name, s.status
       FROM lead_link k JOIN lead l ON l.id = CASE WHEN k.lead_a = @id THEN k.lead_b ELSE k.lead_a END
       JOIN import_batch b ON b.id = l.batch_id JOIN lead_state s ON s.lead_id = l.id
       WHERE k.lead_a = @id OR k.lead_b = @id`,
    )
    .all({ id });
  return {
    lead: { ...lead, extra: lead.extra_json ? JSON.parse(lead.extra_json) : {}, other_phones: otherPhones(db, id) },
    state: db.prepare('SELECT * FROM lead_state WHERE lead_id = ?').get(id),
    batch: db.prepare('SELECT * FROM import_batch WHERE id = ?').get(lead.batch_id),
    import_row: db.prepare('SELECT row_number, warnings_json, raw_json FROM import_row WHERE id = ?').get(lead.import_row_id),
    // The PDF this lead was imported from, when it is still on disk, so the calling screen can show its page.
    source_pdf: lead.source_page != null && !!batchPdf(importsDir, lead.batch_id),
    called_back_at: (db.prepare('SELECT at FROM lead_called_back WHERE lead_id = ?').get(id) as { at: string } | undefined)?.at ?? null,
    appointment: currentAppointment(db, id),
    tags: leadTags(db, id),
    /** Its never-dial tag, when it has one: the Calling screen shows a banner and asks before dialing. */
    never_dial: neverDialOf(db, [id]).get(id) ?? null,
    /** Can go on the call list and be dialed (Settings → Calling, "Can be called when"). */
    callable: callableIds(db, [id]).has(id),
    statuses: leadStatuses(db, id),
    /** Calling screen buttons whose show-when condition is false for this lead now. */
    hidden_buttons: buttonsHiddenFor(db, id),
    custom: leadCustomValues(db, id),
    calls,
    calls_in: callsInForLead(db, id),
    // Notes saved with a call you undid are left out (the undo puts the note back in the form), and so are deleted
    // notes and the old text of edited ones.
    notes: db
      .prepare(`SELECT n.* FROM note n LEFT JOIN call c ON c.id = n.call_id WHERE n.lead_id = ? AND c.voided_at IS NULL AND ${CURRENT_NOTE} ORDER BY n.created_at DESC`)
      .all(id),
    actions: db.prepare('SELECT * FROM lead_action WHERE lead_id = ? ORDER BY created_at DESC').all(id),
    linked,
    changes: db.prepare('SELECT * FROM lead_change WHERE lead_id = ? ORDER BY created_at DESC').all(id),
    events: leadEvents(db, id),
    lead_type: lead.lead_type ? db.prepare('SELECT * FROM lead_type WHERE code = ?').get(lead.lead_type) : null,
    /** Area codes of the county the lead was bought for (not the lead's own phone). */
    county_area_codes: lead.county_key
      ? (db.prepare('SELECT area_code FROM county_area_code WHERE county_key = ? ORDER BY area_code').all(lead.county_key) as { area_code: string }[]).map((r) => r.area_code)
      : [],
  };
}

/** The batch PDF and page a lead was imported from, for turning that page upright. */
export function leadPdfPage(db: DB, importsDir: string, id: string) {
  const lead = db.prepare('SELECT batch_id, source_page FROM lead WHERE id = ?').get(id) as { batch_id: string; source_page: number | null } | undefined;
  if (!lead) throw new DomainError('lead not found', 404);
  const file = lead.source_page != null ? batchPdf(importsDir, lead.batch_id) : null;
  if (!file) throw new DomainError('the PDF for this lead is not on this computer', 404);
  return { file, page: lead.source_page! };
}

/** Marks two leads as the same person, different people, or back to a suggestion. */
export function setLinkStatus(db: DB, id: string, status: 'suggested' | 'same_person' | 'different_person') {
  const old = db.prepare('SELECT * FROM lead_link WHERE id = ?').get(id);
  if (!old) throw new DomainError('link not found', 404);
  db.transaction(() => {
    db.prepare('UPDATE lead_link SET status = ?, resolved_at = ? WHERE id = ?').run(status, status === 'suggested' ? null : nowIso(), id);
    audit(db, 'lead_link', id, 'update', old, { status });
  })();
}
