import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { api, fmtDateTime, fmtDob, fmtDuration, fmtMoney, fmtPhone, fullName, localTime, outcomeText, personAge, type LeadDetail, type Call } from '../api';
import { StatusChips } from './StatusChips';
import { BlockButton, CallInLine, RecordedCall } from './CallsIn';
import { CallArrow } from './CallBar';
import type { CallIn } from '../../shared/phone';
import { useApp } from '../App';
import { describeCallback, fromWall, ymd } from '../when';
import { APPT_RESULT_LABEL, type ApptResult } from '../../shared/appointments';
import { outcomeDef } from '../../shared/outcomes';
import { statusLabel } from '../../shared/leadStatus';
import { calendarTag, leadLink } from '../../shared/leadLink';
import { showCustomValue } from '../../shared/customFields';
import { sheetFacts, type SheetLayout } from '../../shared/sheetLayout';


function leadAge(iso: string | null | undefined) {
  if (!iso) return '';
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  if (days < 0) return '';
  if (days < 60) return `${days} day${days === 1 ? '' : 's'} old`;
  const months = Math.floor(days / 30.44);
  return months < 24 ? `${months} months old` : `${(days / 365.25).toFixed(1)} years old`;
}

const COUNTY_SOURCE: Record<string, string> = { page: 'from the lead page', zip: 'from the ZIP code', city: 'from the city', manual: 'set by you' };

export function StatusBadge({ status }: { status: string }) {
  return <span className={`badge ${status}`}>{statusLabel(status)}</span>;
}

/** How the lead's latest appointment went in Unitrust (color on its calendar), when the extension has seen one. */
export function ApptBadge({ result }: { result: string | null | undefined }) {
  if (!result || !(result in APPT_RESULT_LABEL)) return null;
  return <span className={`badge appt appt-${result}`} title="How the latest appointment went (logged here, or from the Unitrust calendar)">{APPT_RESULT_LABEL[result as ApptResult]}</span>;
}

/** Copies a link to this lead, to paste into its appointment in Unitrust or a calendar. Clicking it opens the lead here. */
export function CopyLeadLink({ leadId, label = 'Copy link' }: { leadId: string; label?: string }) {
  const { toast } = useApp();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(leadLink(location.origin, leadId));
      toast('Link copied. Paste it into the appointment; clicking it opens this lead.');
    } catch {
      toast('Could not copy the link', 'error');
    }
  };
  return <button type="button" className="btn small" onClick={() => void copy()} title="A link to this lead, for the appointment's notes in Unitrust or your calendar">{label}</button>;
}

/** Copies the lead's calendar text and says what was copied. */
export async function copyCalendarTag(l: LeadDetail['lead'], toast: (m: string, kind?: 'error') => void) {
  const tag = calendarTag(l);
  try {
    await navigator.clipboard.writeText(tag);
    toast(l.source_lead_id ? `Copied "${tag}"` : `Copied "${tag}" (this lead has no Lead ID)`);
  } catch {
    toast('Could not copy', 'error');
  }
}

/** "They called me back": flips the mark on a lead and says so. Returns the new value. */
export async function toggleCalledBack(d: LeadDetail, toast: (m: string, kind?: 'error') => void): Promise<string | null> {
  try {
    const r = await api.post<{ called_back_at: string | null }>(`/leads/${d.lead.id}/called-back`, { on: !d.called_back_at });
    toast(r.called_back_at ? `${fullName(d.lead)} called you back ✓` : `Took off "called back" for ${fullName(d.lead)}`);
    return r.called_back_at;
  } catch (e: any) {
    toast(e.message, 'error');
    return d.called_back_at;
  }
}

/** Every number the lead has, main first, each once. */
export function leadNumbers(d: LeadDetail): string[] {
  return [...new Set([d.lead.phone_e164, ...d.lead.other_phones.map((p) => p.e164)].filter((p): p is string => !!p))];
}

/** Header + key facts used on the calling screen and the lead modal. */
export function LeadSummary({
  d, onDial, dialLabel = 'Copy number', dialKey, picked, onEdit, editKey, onCalledBack, calledBackKey, tagKey, sheet, onNeverDial, blockKey,
}: {
  d: LeadDetail;
  /** Which facts show, in what order (the Calling screen's lead sheet); left out, all of them in the usual order. */
  sheet?: SheetLayout;
  /** After the "Never dial" mark changes, so the page can reload the lead. */
  onNeverDial?: () => void;
  /** On the Calling screen: dial (or copy, or show a QR code, per Settings) and start the attempt. */
  onDial?: (e164: string) => void;
  dialLabel?: string;
  dialKey?: string;
  /** Calling from the computer: the number picked with A / D, which C calls, and its place among the lead's numbers. */
  picked?: { e164: string; n: number; of: number; keys: string } | null;
  /** Key that blocks the lead's numbers. */
  blockKey?: string;
  onEdit?: () => void;
  editKey?: string;
  /** After the "called me back" mark changes, so the page can reload the lead. Left out, the tick isn't shown. */
  onCalledBack?: ((at: string | null) => void) | null;
  calledBackKey?: string;
  /** Key that copies the calendar text. */
  tagKey?: string;
}) {
  const l = d.lead;
  const { toast } = useApp();
  // Shown ticked at once; the app's answer follows.
  const [backAt, setBackAt] = useState(d.called_back_at);
  useEffect(() => setBackAt(d.called_back_at), [d.lead.id, d.called_back_at]);
  const flipBack = async () => {
    setBackAt(backAt ? null : new Date().toISOString());
    const at = await toggleCalledBack({ ...d, called_back_at: backAt }, toast);
    setBackAt(at);
    onCalledBack?.(at);
  };
  // Never dial: shown ticked at once; the app's answer follows.
  const [never, setNever] = useState(!!d.never_dial);
  useEffect(() => setNever(!!d.never_dial), [d.lead.id, d.never_dial]);
  const flipNever = async () => {
    const on = !never;
    setNever(on);
    try {
      await api.post(`/leads/${l.id}/never-dial`, { on });
      toast(on ? `${fullName(l)} won't be dialed or put on the call list` : `${fullName(l)} can be dialed again`);
      onNeverDial?.();
    } catch (e: any) {
      setNever(!on);
      toast(e.message, 'error');
    }
  };
  const copy = async (e164: string | null = l.phone_e164) => {
    if (!e164) return;
    if (onDial) return onDial(e164);
    try {
      await navigator.clipboard.writeText(e164.replace(/^\+1/, ''));
      toast('Phone number copied');
    } catch {
      toast('Could not copy; select the number instead', 'error');
    }
  };
  const health = [
    ['Heart attack', l.health_heart_raw], ['Stroke', l.health_stroke_raw], ['Cancer', l.health_cancer_raw], ['Diabetes', l.health_diabetes_raw],
  ].filter(([, v]) => v);
  const warnings: string[] = d.import_row?.warnings_json ? JSON.parse(d.import_row.warnings_json) : [];
  // The passphrase isn't shown (the leads are too old for it to matter); kept out of the sheet's other columns too.
  const { Passphrase: _passphrase, 'Import notes': importNotes, 'Page type': pageType, ...extra } = (l.extra ?? {}) as Record<string, string>;
  // The big number is the one being called: the main number, unless it was ruled out and another one wasn't.
  const blocked: string[] = d.state?.blocked_phones_json ? JSON.parse(d.state.blocked_phones_json) : [];
  const main = picked?.e164 ?? d.state?.active_phone_e164 ?? l.phone_e164;
  const others = ([
    ...(l.phone_e164 ? [['Main', l.phone_e164, l.phone_raw]] : []),
    ...d.lead.other_phones.map((p) => [p.label || 'Other', p.e164, p.raw]),
  ] as [string, string | null, string | null][]).filter(([, e, r]) => (e || r) && !(e && e === main));
  const age = personAge(l);
  return (
    <>
      <div className="lead-head">
        <div>
          <h2>
            <span className="lead-name">{fullName(l)}</span> <StatusChips statuses={d.statuses} />
          </h2>
          {/* The lead's buttons on a line of their own, so they sit in the same place whatever the name's length. */}
          <div className="lead-tools">
            {onEdit && <button className="btn small" onClick={onEdit} title="Edit this lead's details">Edit {editKey && <kbd>{editKey}</kbd>}</button>}
            <CopyLeadLink leadId={l.id} />
            <button type="button" className="btn small" onClick={() => void copyCalendarTag(l, toast)} title="Copies what you type into your calendar for the appointment">
              Copy {calendarTag(l)} {tagKey && <kbd>{tagKey}</kbd>}
            </button>
            {onCalledBack !== null && (
              <label className={`called-back ${backAt ? 'on' : ''}`} title={backAt ? `Marked ${fmtDateTime(backAt)}` : 'Tick when this lead calls you back'}>
                <input type="checkbox" checked={!!backAt} onChange={() => void flipBack()} />
                Called me back {calledBackKey && <kbd>{calledBackKey}</kbd>}
              </label>
            )}
            <label className={`called-back never ${never ? 'on' : ''}`} title="Keeps this lead off the call list, and dialing it asks first">
              <input type="checkbox" checked={never} onChange={() => void flipNever()} />
              Never dial
            </label>
            <BlockButton e164s={leadNumbers(d)} who={fullName(l)} hotkey={blockKey} />
          </div>
          <div className="where">
            {age != null && <><b>Age {age}</b> · </>}
            {[l.city, l.state].filter(Boolean).join(', ')}
            {l.county && <> · <b>{l.county} County</b></>}
            {l.time_zone && <> · <b>{localTime(l.time_zone)}</b> local</>}
          </div>
          {d.appointment && d.appointment.scheduled_for.slice(0, 10) >= ymd(new Date()) && (
            <div className="appt-when" title={d.appointment.source === 'app' ? 'Typed when you set it. Unitrust confirms or moves it.' : 'From the Unitrust calendar'}>
              Appointment <b>{describeCallback(fromWall(d.appointment.scheduled_for))}</b>
              {d.appointment.source === 'app' && <span className="muted"> (not in Unitrust yet)</span>}
            </div>
          )}
        </div>
        <div className="phones">
          <div className="phone-big" style={main && blocked.includes(main) ? { textDecoration: 'line-through' } : undefined}>{main ? fmtPhone(main) : <span className="error">no valid phone</span>}</div>
          {picked && picked.of > 1 && <div className="phone-pick">{picked.n} of {picked.of} {picked.keys}{blocked.includes(main!) && <span className="warn"> · flagged</span>}</div>}
          {main && <button className="btn small" onClick={() => copy(main)}>{dialLabel} {dialKey && <kbd>{dialKey}</kbd>}</button>}
          {others.map(([label, e164, raw], i) => {
            const bad = !!e164 && blocked.includes(e164);
            return (
              <div key={i} className="row" style={{ justifyContent: 'flex-end' }}>
                <span className="muted">{label}</span>
                <span className="alt" style={bad ? { textDecoration: 'line-through' } : undefined}>{e164 ? fmtPhone(e164) : raw}</span>
                {bad && <span className="warn">bad number</span>}
                {e164 && (
                  <button className="btn small" onClick={() => copy(e164)} title={`${dialLabel}: ${label.toLowerCase()} number`}>
                    {onDial ? dialLabel.replace(' number', '') : 'Copy'}
                  </button>
                )}
              </div>
            );
          })}
          {d.state?.block_reason && <div className="help warn">{d.state.block_reason}</div>}
        </div>
      </div>
      {/* What matters most down the left, always in the same five places (a blank one shows a dash); the rest beside it. */}
      <div className="lead-info">
      <div className="key-facts">
        <Fact always label="County" v={l.county} title={l.county_source ? `County ${COUNTY_SOURCE[l.county_source] ?? l.county_source}` : undefined} />
        <Fact always label="State" v={l.state} />
        <Fact always label="Lender" v={l.lender} />
        <Fact always label="Loan amount" v={l.loan_amount_cents != null ? fmtMoney(l.loan_amount_cents) : l.loan_amount_raw} />
        <Fact always label="Address" v={[l.address_line, l.zip].filter(Boolean).join(' ')} />
      </div>
      <div className="facts">
        {(() => {
          const cell: Record<string, ReactNode> = {
            lead_type: <Fact always label="Lead type" v={l.lead_type ? `${l.lead_type}${l.price_cents != null ? ` · ${fmtMoney(l.price_cents)}` : ''}${pageType ? ` · ${pageType}` : ''}` : pageType} />,
            called_in: <Fact always label="Called in" v={l.callin_at ? `${fmtDateTime(l.callin_at)} · ${leadAge(l.callin_at)}` : l.callin_raw} />,
            lead_id: <Fact always label="Lead ID" v={l.source_lead_id} />,
            age: <Fact always label="Age" v={l.dob ? `${age} (from date of birth)` : l.age ?? l.age_raw} />,
            dob: <Fact always label="Date of birth" v={l.dob ? fmtDob(l.dob) : l.dob_raw} />,
            coborrower: <Coborrower l={l} />,
            tobacco: <Fact always label="Tobacco" v={l.tobacco_raw} />,
            batch: <Fact always label="Batch" v={`${d.batch.name}${d.batch.cost_per_lead_cents != null ? ` · ${fmtMoney(d.batch.cost_per_lead_cents)}/lead` : ''}`} />,
            attempts: <Fact always label="Attempts" v={d.state ? `${d.state.attempts_total}${d.state.last_call_at ? ` · last ${fmtDateTime(d.state.last_call_at)}` : ''}` : ''} />,
            health: <Fact always label="Health" className="sensitive" v={health.map(([k, v]) => `${k}: ${v}`).join(' · ')} />,
            page: <Fact always label="PDF page" v={l.source_page} />,
          };
          // Your fields that show for this lead now; one that's needed and blank says so.
          for (const c of d.custom) {
            if (c.shown === false) continue;
            cell[`field:${c.field_id}`] = c.required && c.value == null
              ? <div><label>{c.label}</label><span className="warn">needed</span></div>
              : <Fact always label={c.label} v={showCustomValue(c, c.value)} />;
          }
          // County, lender, loan and address are in the row above; the sheet's other columns get a box of their own below.
          const placed = new Set(['county', 'lender', 'loan', 'address', 'extra']);
          return sheetFacts(sheet, d.custom.map((c) => c.field_id)).filter((f) => f.shown && !placed.has(f.id)).map((f) => <Fragment key={f.id}>{cell[f.id]}</Fragment>);
        })()}
      </div>
      </div>
      {Object.keys(extra).length > 0 && sheetFacts(sheet, []).find((f) => f.id === 'extra')?.shown !== false && (
        <div className="facts sheet-extra" aria-label="Other columns from the sheet">
          {Object.entries(extra).map(([k, v]) => <Fact always key={k} label={k} v={v} />)}
        </div>
      )}
      {d.linked.length > 0 && <LinkedLeads d={d} />}
      {(warnings.length > 0 || importNotes) && <p className="help">Import notes: {[importNotes, ...warnings].filter(Boolean).join(' ')}</p>}
    </>
  );
}

/** The co-borrower on one line: name, age, gender and date of birth; a dash when the lead has none. */
function Coborrower({ l }: { l: LeadDetail['lead'] }) {
  const age = personAge({ dob: l.coborrower_dob, age: l.coborrower_age });
  const known = l.coborrower_name || l.coborrower_dob || age != null || l.coborrower_gender;
  const v = known
    ? [l.coborrower_name ?? 'Name not given', age != null ? `Age ${age}` : null, l.coborrower_gender, l.coborrower_dob ? `Born ${fmtDob(l.coborrower_dob)}` : l.coborrower_dob_raw]
        .filter(Boolean)
        .join(' · ')
    : l.coborrower_signal === 'yes' ? 'Yes, name not given' : null;
  return <Fact always label="Co-borrower" v={v} />;
}

/** One fact: its label over its value on one line (the whole value shows on hover). `always` keeps its place with a dash when it's blank. */
function Fact({ label, v, always, title, className }: { label: string; v: unknown; always?: boolean; title?: string; className?: string }) {
  const blank = v === null || v === undefined || v === '';
  if (blank && !always) return null;
  const text = blank ? '—' : String(v);
  return (
    <div>
      <label>{label}</label>
      <span className={blank ? 'blank' : className} title={blank ? undefined : [text, title].filter(Boolean).join('\n')}>{text}</span>
    </div>
  );
}

function LinkedLeads({ d }: { d: LeadDetail }) {
  const { toast } = useApp();
  const [links, setLinks] = useState(d.linked);
  const set = async (id: string, status: string) => {
    await api.post(`/lead-links/${id}`, { status });
    setLinks((ls) => ls.map((l) => (l.link_id === id ? { ...l, link_status: status } : l)));
    toast('Saved');
  };
  return (
    <div className="card" style={{ padding: 10 }}>
      <b>Same phone as:</b>
      {links.map((k) => (
        <div key={k.link_id} className="row">
          <span>{fullName(k)} · {k.batch_name}</span> <StatusBadge status={k.status} />
          {k.link_status === 'suggested' ? (
            <>
              <button className="btn small" onClick={() => set(k.link_id, 'same_person')}>Same person</button>
              <button className="btn small" onClick={() => set(k.link_id, 'different_person')}>Different person</button>
            </>
          ) : (
            <span className="muted">{k.link_status === 'same_person' ? 'marked same person' : 'marked different person'}</span>
          )}
        </div>
      ))}
    </div>
  );
}

const fmtDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/** Every call is its own entry; changed outcomes show the earlier ones struck through. */
/** A lead's calls, newest first; `limit` shows only that many (the Calling screen's lead sheet), with how many more there are. */
export function CallHistory({ calls: callsOut, callsIn = [], onChange, limit = 0 }: { calls: Call[]; callsIn?: CallIn[]; onChange: () => void; limit?: number }) {
  // Calls you made and calls to your numbers from this lead (answered, missed, voicemails), newest first.
  const all: ({ in: false; c: Call; at: string } | { in: true; c: CallIn; at: string })[] = [
    ...callsOut.map((c) => ({ in: false as const, c, at: c.requested_at })),
    ...callsIn.map((c) => ({ in: true as const, c, at: c.started_at })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const calls = limit > 0 ? all.slice(0, limit) : all;
  const { meta, toast, bumpStats } = useApp();
  const [editing, setEditing] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [due, setDue] = useState('');
  if (!all.length) return <p className="muted">No calls yet.</p>;
  const save = async (c: Call) => {
    try {
      await api.post(`/calls/${c.id}/outcomes`, {
        outcome_code: code,
        expected_current_id: c.current_outcome?.id ?? null,
        callback_due_at: due ? new Date(due).toISOString() : null,
      });
      setEditing(null);
      toast('Outcome changed. The earlier one is kept in history.');
      bumpStats();
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const remove = async (c: Call) => {
    if (!window.confirm('Undo this call? It stays in the history, marked as undone, and stops counting toward the lead and your numbers.')) return;
    try {
      await api.post(`/calls/${c.id}/void`, { reason: 'undone from history' });
      toast('Call undone');
      bumpStats();
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const needsTime = meta?.outcome_codes.find((o) => o.code === code)?.requires_callback_time;
  return (
    <>
    <ul className="history">
      {calls.map((e) => e.in ? (
        <li key={e.c.id} className="call-in"><CallInLine c={e.c} /></li>
      ) : (
        renderCall(e.c)
      ))}
    </ul>
    {all.length > calls.length && <p className="muted">{all.length - calls.length} older call{all.length - calls.length === 1 ? '' : 's'} on the lead page.</p>}
    </>
  );

  function renderCall(c: Call) {
    return (
        <li key={c.id} className={c.voided_at ? 'voided' : ''}>
          <div className="when">
            {c.time_known === 0 ? <>On or before {new Date(c.requested_at).toLocaleDateString()}</> : fmtDateTime(c.requested_at)}{' '}
            <span className="muted">{c.history_source === 'sheet' ? 'from your spreadsheet, exact time unknown' : c.channel === 'manual_log' ? 'logged' : c.state}</span>
          </div>
          <div className="meta">
            {/* Your number → theirs, as on the call bar. */}
            {c.from_e164 ? <><span className="from-id">{c.from_label ? `${c.from_label} — ` : ''}{fmtPhone(c.from_e164)}</span> <CallArrow /> </> : 'to '}{fmtPhone(c.to_e164)}
            {c.talk_seconds != null && <> · {Math.round(c.talk_seconds / 60)} min</>}
            {c.dial_count > 1 && <> · <b>{c.dial_count} dials</b></>}
            {!!c.left_voicemail && <> · left voicemail</>}
            {c.lead_seconds != null && <> · {fmtDuration(c.lead_seconds)} on lead</>}
          </div>
          {c.recordings?.map((r) => <RecordedCall key={r.dial_id} r={r} />)}
          {c.voided_at && <div className="muted">Undone {fmtDateTime(c.voided_at)}. Not counted anywhere.</div>}
          <div>
            {c.outcomes.map((o) => (
              <div key={o.id} className={o.superseded ? 'superseded' : ''}>
                {outcomeText(o)}
                {!!o.do_not_call && <span className="warn"> · do not call</span>}
                {c.outcomes.length > 1 && <span className="muted"> · set {fmtDateTime(o.entered_at)}</span>}
                {o.callback_due_at && <> · call back {o.callback_any_time ? `${fmtDay(o.callback_due_at)}, any time` : fmtDateTime(o.callback_due_at)}</>}
                {!o.callback_due_at && outcomeDef(o.outcome_code)?.callback && !o.superseded && <span className="warn"> · needs a time</span>}
              </div>
            ))}
          </div>
          {c.voided_at ? null : editing === c.id ? (
            <div className="row" style={{ marginTop: 4 }}>
              <select value={code} onChange={(e) => setCode(e.target.value)} aria-label="New outcome">
                {meta?.outcome_codes.map((o) => <option key={o.code} value={o.code}>{o.label}</option>)}
              </select>
              {needsTime ? <input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} aria-label="Callback time" /> : null}
              <button className="btn small primary" onClick={() => save(c)}>Save</button>
              <button className="btn small" onClick={() => setEditing(null)}>Cancel</button>
            </div>
          ) : (
            <div className="row">
              <button className="btn small" onClick={() => { setEditing(c.id); setCode(c.current_outcome?.outcome_code ?? 'no_answer'); setDue(''); }}>
                Change outcome
              </button>
              {c.channel === 'manual_log' && (
                <button className="btn small" onClick={() => remove(c)} title="Logged by mistake? It stays in history but stops counting.">Undo call</button>
              )}
            </div>
          )}
        </li>
    );
  }
}

/** Your notes on a lead, and a box to add one, `rows` lines tall. */
export function Notes({ d, onChange, rows }: { d: LeadDetail; onChange: () => void; rows?: number }) {
  const { toast } = useApp();
  const [text, setText] = useState('');
  const add = async () => {
    if (!text.trim()) return;
    try {
      await api.post(`/leads/${d.lead.id}/notes`, { body: text });
      setText('');
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  return (
    <div>
      <textarea
        id="note-input"
        rows={rows}
        placeholder="Add a note (Ctrl+Enter to save)"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void add();
          }
        }}
      />
      <button className="btn small" onClick={add} disabled={!text.trim()}>Add note</button>
      <ul className="history notes">
        {d.notes.map((n) => <NoteItem key={n.id} n={n} onChange={onChange} />)}
      </ul>
    </div>
  );
}

/** One note, with Edit and Delete. An edit replaces the note (the old text stays in the history kept behind it). */
function NoteItem({ n, onChange }: { n: LeadDetail['notes'][number]; onChange: () => void }) {
  const { toast } = useApp();
  const [draft, setDraft] = useState<string | null>(null);
  const save = async () => {
    if (draft === null || !draft.trim()) return;
    try {
      await api.patch(`/notes/${n.id}`, { body: draft });
      setDraft(null);
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  const remove = async () => {
    if (!window.confirm('Delete this note?')) return;
    try {
      await api.del(`/notes/${n.id}`);
      onChange();
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  return (
    <li>
      <div className="meta">
        {fmtDateTime(n.created_at)}
        {n.edited_at && <span title={`Edited ${fmtDateTime(n.edited_at)}`}> · edited</span>}
        {draft === null && (
          <span className="note-actions">
            {' · '}<button type="button" className="link" onClick={() => setDraft(n.body)}>Edit</button>
            {' · '}<button type="button" className="link" onClick={() => void remove()}>Delete</button>
          </span>
        )}
      </div>
      {draft === null ? n.body : (
        <>
          <textarea
            autoFocus
            aria-label="Edit note"
            rows={Math.min(8, Math.max(2, draft.split('\n').length))}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void save();
              } else if (e.key === 'Escape') {
                e.stopPropagation();
                setDraft(null);
              }
            }}
          />
          <button type="button" className="btn small primary" onClick={() => void save()} disabled={!draft.trim()}>Save</button>{' '}
          <button type="button" className="btn small" onClick={() => setDraft(null)}>Cancel</button>
        </>
      )}
    </li>
  );
}
