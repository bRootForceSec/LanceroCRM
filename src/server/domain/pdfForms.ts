import type { FieldValues } from './importer.js';
import type { ReadIssue } from './pdfReader.js';
import { normalizeGender, splitPhones } from './normalize.js';
import { addPhoneLine, phoneLinesText, type PhoneLine } from '../../shared/phones.js';

// Typed lead pages that aren't the Call-in Delivery Notice: the Telemarketing Call Center info requests
// (mortgage protection and final expense), the Online / Letter Lead Templates, and the call-center
// printouts (Name, Address, Phone list, Date Added, then the agent's notes). Each is read line by line from
// where its text sits. A page that is none of these stays with the AI reader.

export interface TextItem {
  str: string;
  x: number;
  /** From the top of the page. */
  y: number;
  h: number;
}

export interface FormRead {
  fields: FieldValues;
  extra: Record<string, string>;
  raw: Record<string, string>;
  issues: ReadIssue[];
}

interface Line {
  y: number;
  items: TextItem[];
  text: string;
}

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Pieces on the same baseline (within a few points), left to right. */
function toLines(items: TextItem[]): Line[] {
  const lines: Line[] = [];
  for (const it of [...items].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const last = lines[lines.length - 1];
    if (last && it.y - last.y <= 3) last.items.push(it);
    else lines.push({ y: it.y, items: [it], text: '' });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.text = clean(l.items.map((i) => i.str).join(' '));
  }
  return lines;
}

/** "Westerville OH 43081-7675 (Franklin County)", "Toledo, OH 43612", "SHARONVILLE OH 45241". */
const CITY_LINE = /^(.+?),?\s+([A-Za-z]{2})\.?,?\s+(\d{5}(?:-?\d{4})?)(?:\s*\((.+?)(?:\s+County)?\))?$/i;

function putCityLine(f: FieldValues, s: string): boolean {
  const m = clean(s).match(CITY_LINE);
  if (!m) return false;
  f.city = m[1]!.trim();
  f.state = m[2]!.toUpperCase();
  f.zip = m[3]!;
  if (m[4]) f.county = m[4].trim();
  return true;
}

/** Collects the page's numbers: the first is the lead's phone, the rest go in other_phones. */
class Phones {
  rows: PhoneLine[] = [];
  add(number: string, label: string) {
    for (const n of splitPhones(number.replace(/^[\s/]+|[\s/]+$/g, ''))) this.rows = addPhoneLine(this.rows, { number: n, label });
  }
  put(f: FieldValues) {
    const [first, ...rest] = this.rows;
    if (!first) return;
    f.phone = first.number;
    if (rest.length) f.other_phones = phoneLinesText(rest);
  }
}

const AMOUNT = /^\$?\d{1,3}(?:,\d{3})+(?:\.\d{2})?$|^\$?\d{4,7}(?:\.\d{2})?$/;
const MORTGAGE_ID = /^\d{3}-?\d{3}-?\d{3}$/;
const isPhone = (s: string) => /^[\d\s().+-]+$/.test(s) && s.replace(/\D/g, '').length === 10;
const blankish = (s: string) => !s || /^(null|n\/?a|none|-+)$/i.test(s);

export function readFormPage(items: TextItem[]): FormRead | null {
  const lines = toLines(items);
  const all = lines.map((l) => l.text).join('\n');
  if (/telemarketing call center/i.test(all)) return readTelemarketing(lines);
  if (/lead template/i.test(all) && /current information/i.test(all)) return readTemplate(items, lines, all);
  if (lines.some((l) => /^name:/i.test(l.text)) && lines.some((l) => /^phone:/i.test(l.text)) && lines.some((l) => /^notes:/i.test(l.text))) {
    return readCallCenter(lines);
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Telemarketing Call Center: "LABEL: value" lines.

type Put = (r: FormRead, v: string, p: Phones) => void;

const TM_LABELS: { re: RegExp; name: string; put: Put }[] = [
  { re: /^mortgage id\s*#?:?/i, name: 'Mortgage ID#', put: (r, v) => { r.fields.source_lead_id = v; } },
  { re: /^date generated:?/i, name: 'Date Generated', put: (r, v) => { r.fields.callin_date = v; } },
  { re: /^(borrower|name):/i, name: 'Borrower', put: (r, v) => { r.fields.full_name = v; } },
  { re: /^address:/i, name: 'Address', put: (r, v) => { r.fields.address = v.replace(/,$/, ''); } },
  {
    re: /^city,? state,? zip:/i,
    name: 'City, State, Zip',
    put: (r, v) => { if (!putCityLine(r.fields, v)) r.fields.city = v; },
  },
  { re: /^co-?borrower:/i, name: 'Co-Borrower', put: (r, v) => { r.fields.coborrower_name = v; } },
  { re: /^cb age:/i, name: 'CB Age', put: (r, v) => { r.fields.coborrower_age = v; } },
  { re: /^age:/i, name: 'Age', put: (r, v) => { r.fields.age = v; } },
  { re: /^phone:/i, name: 'Phone', put: (_r, v, p) => p.add(v, '') },
  { re: /^email:/i, name: 'Email', put: (r, v) => { r.fields.email = v; } },
  { re: /^lender:/i, name: 'Lender', put: (r, v) => { r.fields.lender = v; } },
  { re: /^mtg amount:/i, name: 'Mtg Amount', put: (r, v) => { r.fields.loan_amount = v; } },
  { re: /^coverage amount:/i, name: 'Coverage Amount', put: (r, v) => { r.extra['Coverage amount'] = v; } },
  { re: /^self or spouse coverage too\??:?/i, name: 'Self or Spouse Coverage Too?', put: (r, v) => { r.extra['Self or spouse coverage'] = v; } },
  { re: /^record date:/i, name: 'Record Date', put: (r, v) => { r.extra['Record date'] = v; } },
  { re: /^code word:/i, name: 'Code Word', put: (r, v) => { r.fields.passphrase = v; } },
  { re: /^beneficiary:/i, name: 'Beneficiary', put: (r, v) => { r.extra.Beneficiary = v; } },
];

function readTelemarketing(lines: Line[]): FormRead {
  const r: FormRead = { fields: {}, extra: {}, raw: {}, issues: [] };
  const phones = new Phones();
  const finalExpense = lines.some((l) => /final expense info request/i.test(l.text));
  r.extra['Page type'] = finalExpense ? 'Telemarketing, final expense' : 'Telemarketing, mortgage protection';
  for (const l of lines) {
    const def = TM_LABELS.find((d) => d.re.test(l.text));
    if (!def) continue;
    const v = clean(l.text.replace(def.re, ''));
    if (blankish(v)) continue;
    r.raw[def.name] = v;
    def.put(r, v, phones);
  }
  phones.put(r.fields);
  return r;
}

// ---------------------------------------------------------------------------------------------
// Online / Letter Lead Template: the mailing block (Current Information, Requested Changes), then two columns
// of labelled answers for the borrower and the co-borrower or spouse.

const SIDE_LABELS: { re: RegExp; key: string }[] = [
  { re: /^date of birth\s*:?$/i, key: 'dob' },
  { re: /^gender\s*:?$/i, key: 'gender' },
  { re: /^home phone ?#?\s*:?$/i, key: 'home' },
  { re: /^work phone\/cell ?#?\s*:?$/i, key: 'work' },
  { re: /^best time to call\s*:?$/i, key: 'best_time' },
  { re: /^call at\s*:?$/i, key: 'call_at' },
  { re: /^contact person\s*:?$/i, key: 'contact' },
  { re: /^email\s*:?$/i, key: 'email' },
  { re: /^height\s*:?$/i, key: 'height' },
  { re: /^weight\s*:?$/i, key: 'weight' },
  { re: /^smoker\s*:?$/i, key: 'smoker' },
  { re: /^comments\s*:?$/i, key: 'comments' },
];

const comparable = (s: string) =>
  s.toLowerCase().replace(/\(.*?county\)/g, '').replace(/\(\d{1,2}\/\d{1,2}\/\d{2,4}\)/g, '').replace(/[^a-z0-9]/g, '');

function readTemplate(items: TextItem[], lines: Line[], all: string): FormRead | null {
  const r: FormRead = { fields: {}, extra: {}, raw: {}, issues: [] };
  r.extra['Page type'] = /online lead template/i.test(all) ? 'Online lead template' : 'Letter lead template';
  const head = items.find((i) => /^current information$/i.test(clean(i.str)));
  const changes = items.find((i) => /^requested changes$/i.test(clean(i.str)));
  const labels = items
    .map((i) => ({ ...i, key: SIDE_LABELS.find((d) => d.re.test(clean(i.str)))?.key }))
    .filter((i): i is TextItem & { key: string } => !!i.key);
  const top = labels.reduce((m, l) => Math.min(m, l.y), Infinity);
  if (!head || !Number.isFinite(top)) return null;
  const blockEnd = lines.find((l) => l.y > head.y && /mortgage holder/i.test(l.text))?.y ?? top;
  const split = changes ? changes.x - 10 : Infinity;

  // The mailing block: name, street, "City ST ZIP (County)", lender, "$amount (record date)".
  const block = items.filter((i) => i.y > head.y + 3 && i.y < blockEnd - 3);
  const current = toLines(block.filter((i) => i.x < split));
  const requested = toLines(block.filter((i) => i.x >= split));
  const roles: string[] = [];
  const cityAt = current.findIndex((l, n) => n > 0 && CITY_LINE.test(l.text));
  current.forEach((l, n) => {
    if (n === 0) {
      r.fields.full_name = l.text;
      roles.push('Name');
    } else if (cityAt < 0 || n < cityAt) {
      r.fields.address = r.fields.address ? `${r.fields.address} ${l.text}` : l.text;
      roles.push('Address');
    } else if (n === cityAt) {
      putCityLine(r.fields, l.text);
      roles.push('City');
    } else {
      const m = l.text.match(/^(\$?[\d,]+(?:\.\d{2})?)\s*(?:\((\d{1,2}\/\d{1,2}\/\d{2,4})\))?$/);
      if (m) {
        r.fields.loan_amount = m[1]!;
        if (m[2]) r.extra['Record date'] = m[2];
        roles.push('Amount');
      } else {
        r.fields.lender ??= l.text;
        roles.push('Lender');
      }
    }
  });
  current.forEach((l, n) => { r.raw[`Current Information ${n + 1}`] = l.text; });

  // What the lead wrote in Requested Changes is kept as a note; the printed values stay.
  const asked: string[] = [];
  for (const q of requested) {
    r.raw[`Requested Changes ${asked.length + 1}`] = q.text;
    const n = current.findIndex((l) => Math.abs(l.y - q.y) < 6);
    const was = n >= 0 ? current[n]!.text : '';
    const same = roles[n] === 'Amount' ? was.replace(/\(.*\)/, '').replace(/\D/g, '') === q.text.replace(/\D/g, '') : comparable(was) === comparable(q.text);
    if (!same) asked.push(`${roles[n] ?? 'Other'}: ${q.text}`);
  }

  // The two columns of answers. A value belongs to the closest label above it (or on its line) in its column.
  const rightX = labels.find((l) => l.key === 'work' || l.key === 'email' || l.key === 'call_at')?.x;
  const side = (x: number) => (rightX !== undefined && x >= rightX - 5 ? 'co' : 'b');
  const comments = labels.find((l) => l.key === 'comments');
  const values = new Map<string, string[]>();
  const commentLines: string[] = [];
  const labelSet = new Set<TextItem>(labels);
  const answers = items.filter((i) => i.y >= top - 3 && !labelSet.has(i) && clean(i.str) && clean(i.str) !== ':');
  for (const l of toLines(answers.filter((i) => comments && i.y > comments.y + 3))) commentLines.push(l.text);
  for (const it of answers) {
    if (comments && it.y > comments.y + 3) continue;
    const s = side(it.x);
    const label = labels
      .filter((l) => side(l.x) === s && l.y <= it.y + 3 && it.y - l.y < 15 && l.x < it.x)
      .sort((a, b) => b.y - a.y)[0];
    if (!label) continue;
    const k = `${s}:${label.key}`;
    values.set(k, [...(values.get(k) ?? []), clean(it.str)]);
  }
  const get = (k: string) => {
    const v = clean((values.get(k) ?? []).join(' '));
    return blankish(v) ? '' : v;
  };
  const phones = new Phones();
  const set = (k: string, name: string, put: (v: string) => void) => {
    const v = get(k);
    if (!v) return;
    r.raw[name] = v;
    put(v);
  };
  // Some leads write their age in the date of birth box.
  set('b:dob', 'Date of Birth', (v) => { if (/^\d{1,3}$/.test(v)) r.fields.age = v; else r.fields.dob = v; });
  set('b:gender', 'Gender', (v) => { r.extra.Gender = normalizeGender(v) ?? v; });
  set('b:home', 'Home Phone #', (v) => phones.add(v, 'Home'));
  set('co:work', 'Work Phone/Cell #', (v) => phones.add(v, 'Work/Cell'));
  set('b:contact', 'Contact Person', (v) => { r.extra['Contact person'] = v; });
  set('co:email', 'Email', (v) => { r.fields.email = v; });
  set('b:height', 'Height', (v) => { r.extra.Height = v; });
  set('b:weight', 'Weight', (v) => { r.extra.Weight = v; });
  set('b:smoker', 'Smoker', (v) => { r.fields.tobacco = v; });
  let co = false;
  const coSet = (k: string, name: string, put: (v: string) => void) => set(k, name, (v) => { co = true; put(v); });
  coSet('co:dob', 'Co-Borrower Date of Birth', (v) => { if (/^\d{1,3}$/.test(v)) r.fields.coborrower_age = v; else r.fields.coborrower_dob = v; });
  coSet('co:gender', 'Co-Borrower Gender', (v) => { r.fields.coborrower_gender = v; });
  coSet('co:height', 'Co-Borrower Height', (v) => { r.extra['Co-borrower height'] = v; });
  coSet('co:weight', 'Co-Borrower Weight', (v) => { r.extra['Co-borrower weight'] = v; });
  coSet('co:smoker', 'Co-Borrower Smoker', (v) => { r.extra['Co-borrower smoker'] = v; });
  // Answers in the co-borrower column with no second name printed: there is a co-borrower, name not given.
  if (co && !/\s&\s/.test(r.fields.full_name ?? '')) r.fields.coborrower = 'Yes';
  phones.put(r.fields);

  const note: string[] = [];
  if (commentLines.length) {
    r.raw.Comments = commentLines.join(' ');
    note.push(commentLines.join(' '));
  }
  if (asked.length) note.push(`Requested changes: ${asked.join('; ')}`);
  if (note.length) r.fields.note = note.join('\n');
  return r;
}

// ---------------------------------------------------------------------------------------------
// Call-center printout: Name, Address, a Phone list (a 9-digit Mortgage ID may be in it), Status and
// Date Added, then Notes. The agent's typed notes follow a pattern: each person's first name with NT (no
// tobacco) or T and their age, "PW" and the code word, the lender, the loan amount, and the beneficiary.

const PERSON = /^(?:([A-Za-z][A-Za-z'.-]*)\s+)?(NT|T)(?:\s+(\d{1,3}))?$/i;

function readCallCenter(lines: Line[]): FormRead {
  const r: FormRead = { fields: {}, extra: {}, raw: {}, issues: [] };
  r.extra['Page type'] = 'Call-center printout';
  const phones = new Phones();
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l.text));
  const nameAt = at(/^name:/i);
  const phoneAt = at(/^phone:/i);
  const statusAt = at(/^status:/i);
  const notesAt = at(/^notes:/i);

  // Name and Address share a line; the address runs onto the next lines (street, then "CITY, ST ZIP").
  const nameLine = lines[nameAt]!;
  const addrLabel = nameLine.items.find((i) => /^address:/i.test(clean(i.str)));
  const after = (l: Line, from: number, to = Infinity) => clean(l.items.filter((i) => i.x >= from && i.x < to).map((i) => i.str).join(' '));
  const nameLabel = nameLine.items[0]!;
  const name = clean(after(nameLine, nameLabel.x, addrLabel?.x).replace(/^name:\s*/i, ''));
  if (name) r.fields.full_name = r.raw.Name = name;
  if (addrLabel) {
    const parts = [after(nameLine, addrLabel.x).replace(/^address:\s*/i, '')];
    for (const l of lines.slice(nameAt + 1, phoneAt < 0 ? undefined : phoneAt)) parts.push(after(l, addrLabel.x - 5));
    const kept = parts.map(clean).filter(Boolean);
    r.raw.Address = kept.join(', ');
    const cityAt = kept.findIndex((p) => CITY_LINE.test(p));
    if (cityAt >= 0) putCityLine(r.fields, kept[cityAt]!);
    const street = kept.filter((_, n) => n !== cityAt).join(' ');
    if (street) r.fields.address = street;
  }

  // Phone list, up to Status.
  const listed: string[] = [];
  for (const l of lines.slice(phoneAt, statusAt < 0 ? notesAt : statusAt)) {
    for (const it of l.items) {
      const s = clean(it.str.replace(/^phone:\s*/i, ''));
      if (!s || /^phone:$/i.test(s)) continue;
      listed.push(s);
      const d = s.replace(/\D/g, '');
      if (d.length === 9 && /^[\d\s-]+$/.test(s)) r.fields.source_lead_id ??= d;
      else phones.add(s, '');
    }
  }
  if (listed.length) r.raw.Phone = listed.join(', ');

  const status = lines[statusAt];
  if (status) {
    const m = status.text.match(/date added:\s*(.+)$/i);
    if (m) r.fields.callin_date = r.raw['Date Added'] = clean(m[1]!);
  }

  // Notes: up to the rule under the lead. Lines starting "--" are the call log.
  const notes: string[] = [];
  for (const l of lines.slice(notesAt + 1)) {
    if (/^_{5,}/.test(l.text) || /^page \d+\s*\/\s*\d+$/i.test(l.text)) break;
    if (l.text.startsWith('--')) continue;
    notes.push(l.text);
  }
  if (notes.length) r.raw.Notes = notes.join('\n');
  const used = new Set<number>();
  const people: { name: string | null; tobacco: string; age: string | null }[] = [];
  notes.forEach((s, n) => {
    if (used.has(n)) return;
    let m = s.match(PERSON);
    if (m) {
      let age = m[3] ?? null;
      if (!age && /^\d{1,3}$/.test(notes[n + 1] ?? '')) {
        age = notes[n + 1]!;
        used.add(n + 1);
      }
      people.push({ name: m[1] ?? null, tobacco: m[2]!.toUpperCase() === 'T' ? 'Yes' : 'No', age });
      used.add(n);
    } else if ((m = s.match(/^PW\s+(.+)$/i))) {
      r.fields.passphrase = m[1]!.trim();
      used.add(n);
    } else if (/each other as benefic/i.test(s)) {
      r.extra.Beneficiary = 'Each other';
    } else if ((m = s.match(/^(.+?)\s+as\s+benefic\w*\.?$/i))) {
      r.extra.Beneficiary = m[1]!;
      used.add(n);
    } else if (isPhone(s)) {
      phones.add(s, 'From the notes');
      used.add(n);
    } else if (MORTGAGE_ID.test(s)) {
      r.fields.source_lead_id ??= s.replace(/\D/g, '');
      used.add(n);
    }
  });
  // The loan amount, and the lender on the line before it (or after the code word when no amount is given).
  const amountAt = notes.findIndex((s, n) => !used.has(n) && AMOUNT.test(s));
  if (amountAt >= 0) {
    r.fields.loan_amount = notes[amountAt]!;
    used.add(amountAt);
  }
  const pwAt = notes.findIndex((s) => /^PW\s/i.test(s));
  const lenderAt = amountAt > 0 ? amountAt - 1 : pwAt >= 0 ? pwAt + 1 : -1;
  if (lenderAt >= 0 && !used.has(lenderAt) && /[a-z]{2}/i.test(notes[lenderAt] ?? '') && !/[.!?]$/.test(notes[lenderAt]!)) {
    r.fields.lender = notes[lenderAt]!;
    used.add(lenderAt);
  }

  // Which person is the borrower: the one with the borrower's first name, else the one with no name given.
  const first = (r.fields.full_name ?? '').split(/\s+/)[0]?.toLowerCase();
  let b = people.findIndex((p) => p.name?.toLowerCase() === first);
  if (b < 0) b = people.findIndex((p) => !p.name);
  if (b < 0 && people.length) {
    b = 0;
    r.issues.push({
      field: 'age',
      message: `The notes give ages for ${people.map((p) => p.name).join(' and ')}, none named like the borrower. ${people[0]!.name}'s is used as the borrower's; check it.`,
      blocking: false,
      kind: 'note',
    });
  }
  const borrower = people[b];
  if (borrower) {
    if (borrower.age) r.fields.age = borrower.age;
    r.fields.tobacco = borrower.tobacco;
  }
  const other = people.find((_, n) => n !== b);
  if (other) {
    if (other.name) r.fields.coborrower_name = other.name;
    else r.fields.coborrower = 'Yes';
    if (other.age) r.fields.coborrower_age = other.age;
    r.extra['Co-borrower tobacco'] = other.tobacco;
  }

  const rest = notes.filter((_, n) => !used.has(n));
  if (rest.length) r.fields.note = rest.join('\n');
  phones.put(r.fields);
  return r;
}
