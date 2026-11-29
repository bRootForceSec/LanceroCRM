import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';

// Synthetic lead PDFs in the "Call-in Delivery Notice" layout, with made-up people.
// Positions follow the real notices (612x792 pt page; y measured from the top).

export interface FakeLead {
  id?: string;
  callin?: string;
  lastAction?: string[];
  name?: string[];
  coborrower?: string;
  age?: string;
  lender?: string;
  amount?: string;
  address?: string;
  city?: string;
  state?: string;
  zip?: string;
  county?: string;
  tobacco?: string;
  health?: string;
  calledFrom?: string;
  phone?: string;
  alt?: string;
  /** Where the ZIP code starts, when it isn't under its label (some notices print it further left). */
  zipX?: number;
  /** Turn the page sideways, as on some scans. */
  rotate?: boolean;
}

const LEFT = 54;
const SUB = 198;
const RIGHT = 324;

export async function makeLeadPdf(pages: (FakeLead | 'scan')[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const p of pages) {
    const page = doc.addPage([612, 792]);
    if (p === 'scan') {
      // No text layer at all, like a scanned mailer card.
      page.drawRectangle({ x: 50, y: 300, width: 300, height: 150, borderWidth: 2 });
      continue;
    }
    const t = (s: string | undefined, x: number, top: number, size = 10) => {
      if (s) page.drawText(s, { x, y: 792 - top, size, font });
    };
    t('Mortgage Identification Number:', LEFT, 136);
    t('Call-in Date & Time:', LEFT, 180);
    t('Last Action:', LEFT, 224);
    t('Borrower Name:', LEFT, 273);
    t('Co-Borrower:', LEFT, 331);
    t('Borrower Age:', SUB, 331);
    t('Lender:', LEFT, 375);
    t('Mortgage Amount:', LEFT, 419);
    t('Borrower Address:', LEFT, 463);
    t('City:', LEFT, 507);
    t('State:', LEFT, 551);
    t('Zip Code:', SUB, 551);
    t('County:', LEFT, 595);
    t('Borrower Tobacco last 12 mos:', LEFT, 639);
    t('Borrower: Any History of the following:', LEFT, 683);
    t('Heart Attack, Stroke, Cancer, or Diabetes?', LEFT, 698);
    t('MORTGAGE PROTECTION', RIGHT, 53, 14);
    t('Our records indicate that when you closed on', RIGHT, 177);
    t('THE REFERENCED MORTGAGE', RIGHT, 355);
    t('BORROWER CONTACT INFORMATION:', RIGHT, 504);
    t('Called in From:', RIGHT, 536);
    t('Contact Phone Number:', RIGHT, 580);
    t('Alternate Phone Number:', RIGHT, 624);
    t('******* THIS IS NOT AN APPLICATION FOR', RIGHT, 685);
    t('INSURANCE COVERAGE.', RIGHT, 699);

    t(p.id, LEFT, 160);
    t(p.callin, LEFT, 202);
    (p.lastAction ?? []).forEach((v, i) => t(v, LEFT, 240 + i * 9));
    (p.name ?? []).forEach((v, i) => t(v, LEFT, 289 + i * 16));
    t(p.coborrower, LEFT + 2, 349);
    t(p.age, SUB + 2, 346);
    t(p.lender, LEFT, 396);
    t(p.amount, LEFT, 443);
    t(p.address, LEFT, 485);
    t(p.city, LEFT, 527);
    t(p.state, LEFT, 575);
    t(p.zip, p.zipX ?? SUB - 4, 576);
    t(p.county, LEFT, 618);
    t(p.tobacco, LEFT, 660);
    t(p.health, LEFT, 715);
    t(p.calledFrom, RIGHT, 559);
    t(p.phone, RIGHT, 605);
    t(p.alt, RIGHT, 648);
    if (p.rotate) page.setRotation(degrees(90));
  }
  return doc.save();
}

export const FAKE: FakeLead[] = [
  {
    id: '900000001', callin: '7/15/2026 11:31 AM EDT', lastAction: ['INCOMPLETE'], name: ['ALEX', 'SAMPLEPERSON'],
    coborrower: 'No', age: '61', lender: 'EXAMPLE FEDERAL C', amount: '$100,000.00', address: '100 W TEST ST',
    city: 'SOUTH BEND', state: 'IN', zip: '46619', county: 'ST JOSEPH', calledFrom: '(574) 555-0100', phone: '(574) 555-0100',
  },
  {
    id: '900000002', callin: '04/01/26 9:21 am', lastAction: ['CALL COMPLETED', 'INCOMPLETE'], name: ['JORDAN TESTER'],
    coborrower: 'Yes', age: '54', lender: 'DEMO EQUITY PARTNERS', amount: '$76,987', address: '200 MOCK CT',
    city: 'ELKHART', state: 'IN', zip: '46514', county: 'ELKHART COUNTY', calledFrom: '(574) 555-0111', phone: '(574) 555-0112',
    alt: '(574) 555-0113', tobacco: 'No', health: 'No', rotate: true,
  },
];

// Other typed layouts, drawn from text placed where the real pages put it: [x, top, text], one array per page.
export type TextPage = [number, number, string][];

export async function makeTextPdf(pages: TextPage[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const items of pages) {
    const page = doc.addPage([612, 792]);
    for (const [x, top, s] of items) page.drawText(s, { x, y: 792 - top, size: 10, font });
  }
  return doc.save();
}

const tmFooter: TextPage = [
  [36, 425, 'THIS CLIENT WAS INFORMED THAT AN AGENT WOULD CONTACT THEM WITHIN 24 HOURS TO REVIEW THEIR'],
  [36, 439, 'MORTGAGE PROTECTION OPTIONS. PLEASE REFERENCE THE CODE WORD PROVIDED BY THE CLIENT WHEN'],
];

/** Telemarketing Call Center, mortgage protection (made-up people). */
export const TELE_MORTGAGE: TextPage = [
  [37, 67, 'MORTGAGE ID#'], [152, 67, '900000301'],
  [36, 85, 'Date Generated:'], [158, 85, '11/14/25'],
  [36, 108, 'TELEMARKETING CALL CENTER'],
  [36, 161, 'MORTGAGE PROTECTION INFO REQUEST'],
  [36, 204, 'BORROWER:'], [116, 204, 'DALE'], [208, 204, 'EXAMPLETON'],
  [36, 218, 'ADDRESS:'], [105, 218, '2215 SAMPLE TRL,'],
  [36, 232, 'CITY, STATE, ZIP:'], [142, 232, 'LONDON'], [250, 232, 'OH'], [357, 232, '43140'],
  [36, 246, 'AGE:'], [70, 246, '62'],
  [36, 273, 'CO-BORROWER:'], [139, 273, 'DANA EXAMPLETON'],
  [36, 287, 'CB AGE:'], [89, 287, '53'],
  [36, 314, 'PHONE:'], [84, 314, '(614) 555-0175'],
  [36, 341, 'LENDER:'], [92, 341, 'VILLAGE TEST AND INVESTMENT'],
  [36, 356, 'MTG AMOUNT:'], [125, 356, '$397,580'],
  [36, 370, 'RECORD DATE:'], [129, 370, '11/07/25'],
  [36, 384, 'CODE WORD:'], [120, 384, 'GREEN'],
  [36, 398, 'BENEFICIARY:'], [120, 398, 'HUSBAND'],
  ...tmFooter,
];

/** Telemarketing Call Center, final expense. */
export const TELE_FINAL_EXPENSE: TextPage = [
  [72, 83, 'Date Generated'], [160, 83, '12/11/25'],
  [72, 102, 'TELEMARKETING CALL CENTER'],
  [72, 154, 'FINAL EXPENSE INFO REQUEST'],
  [72, 198, 'NAME:'], [115, 198, 'Fern Sampleby'],
  [72, 212, 'ADDRESS:'], [136, 212, '3926 Test Ave'],
  [72, 226, 'CITY, STATE, ZIP:'], [176, 226, 'Toledo, OH 43612'],
  [72, 239, 'AGE:'], [104, 239, '63'],
  [72, 267, 'COVERAGE AMOUNT:'], [203, 267, '20000'],
  [72, 281, 'SELF OR SPOUSE COVERAGE TOO?'], [288, 281, 'SELF'],
  [72, 309, 'PHONE:'], [121, 309, '(419) 555-0181 /'],
  [72, 322, 'EMAIL:'], [120, 322, 'null'],
  [72, 350, 'CODE WORD:'], [157, 350, 'RED'],
  [72, 364, 'BENEFICIARY:'], [158, 364, 'DAUGHTER'],
];

const templateBody: TextPage = [
  [40, 292, 'As a "Mortgage Holder" you may qualify to participate in a low cost'],
  [40, 446, 'For complete details at no cost or obligation, simply complete and return this ENTIRE form'],
  [147, 500, 'Borrower'], [379, 500, 'Co-Borrower/Spouse'],
  [51, 522, 'Date of Birth'], [108, 522, ':'], [315, 522, 'Date of Birth'], [372, 522, ':'],
  [51, 543, 'Gender:'], [315, 543, 'Gender:'],
  [51, 564, 'Home Phone #:'], [315, 564, 'Work Phone/Cell #:'],
  [51, 587, 'Best Time To Call:'], [315, 586, 'Call At:'],
  [51, 610, 'Contact Person:'], [315, 610, 'Email:'],
  [51, 632, 'Height:'], [315, 632, 'Height:'],
  [51, 655, 'Weight:'], [315, 655, 'Weight:'],
  [51, 677, 'Smoker:'], [315, 677, 'Smoker:'],
  [51, 699, 'Comments:'],
];

/** Online Lead Template: a couple, both columns filled, a requested name change and a comment. */
export const ONLINE_TEMPLATE: TextPage = [
  [40, 29, 'Online Lead Template - This Individual Responded Online'],
  [204, 62, 'Important Notification:'],
  [45, 133, 'Current Information'], [319, 133, 'Requested Changes'],
  [43, 148, 'Morgan Q Testcase & Riley Testcase'], [316, 148, 'morgan quinn testcase sr'],
  [43, 174, '456 Example Ave'], [318, 174, '456 Example Ave'],
  [43, 201, 'Springfield OH 45503-4158 (Clark County)'], [317, 201, 'Springfield OH 45503-4158'],
  [43, 228, 'Veterans Sample Home Loans'],
  [42, 254, '$142,090 (05/06/2025)'], [317, 254, '142090'],
  ...templateBody,
  [119, 521, '12/27/1959'], [381, 521, '2/23/1961'],
  [92, 543, 'M'], [357, 543, 'F'],
  [124, 564, '9375550142'], [407, 564, '9375550199'],
  [135, 586, 'Morning'], [351, 586, 'Cell/Work'],
  [122, 610, 'Morgan Testcase'], [345, 610, 'morgan@example.com'],
  [88, 632, '5 ft 10 in'], [350, 632, '5 ft 6 in'],
  [87, 655, '175'], [351, 655, '140'],
  [88, 677, 'No'], [355, 677, 'No'],
  [51, 712, 'how much'],
];

/** Letter Lead Template: values sit a little below their labels; an age written in the birth date box. */
export const LETTER_TEMPLATE: TextPage = [
  [47, 39, 'Letter'], [78, 39, 'Lead Template'],
  [45, 133, 'Current Information'], [319, 133, 'Requested Changes'],
  [51, 160, 'Wes H Fakeman'],
  [51, 186, '1209 E 5th St'],
  [51, 212, 'Muncie, IN 47302-3508 (Delaware County)'],
  [51, 238, 'Member Test Mortgage'],
  [50, 264, '$106,400 (01/31/2025)'],
  ...templateBody,
  [125, 527, '57'],
  [99, 549, 'M'], [356, 549, 'F'],
  [405, 570, '(765) 555-0148'],
  [140, 592, 'ANYTIME'],
  [95, 638, '5 ft 10 in'], [349, 637, '5 ft 5 in'],
  [94, 660, '265'], [351, 660, '195'],
  [95, 682, 'N'], [355, 682, 'N'],
];

/** Call-center printout: a Mortgage ID in the phone list, a number twice, and the agent's notes. */
export const CALL_CENTER: TextPage = [
  [60, 67, 'Name:'], [102, 67, 'RONNIE SAMPLEMAN'], [258, 67, 'Address:'], [315, 67, '12421 E TEST ROAD 125 S'],
  [315, 81, 'SELMA, IN 47383'],
  [60, 109, 'Phone:'], [102, 109, '(765) 555-0182'],
  [102, 124, '(765) 555-0127'],
  [102, 138, '(765) 555-0182'],
  [102, 152, '900000401'],
  [60, 180, 'Status:'], [102, 180, 'Lead Generated'], [258, 180, 'Date Added:'], [329, 180, '2026-01-14 07:59:48'],
  [60, 212, 'Notes:'],
  [60, 226, '-- 01/14/2026 @ 12:56 PM CST -- Agent Example (left via disposition) -- (765) 555-0182 -- Lead Generated'],
  [60, 240, 'SPOKE WITH KAREN. SHE AND RONNIE WOULD USE EACH OTHER AS BENEFICIARIES.'],
  [60, 254, 'KAREN NT 67'],
  [60, 268, 'RONNIE T 71'],
  [60, 282, 'PW 12421'],
  [60, 297, 'FEDERAL TEST SVGS BANK'],
  [60, 311, '189000'],
  [60, 325, 'CALL AFTER 5, WORKS DAYS'],
  [67, 339, '___________________________________________________________________________________'],
  [275, 760, 'Page 10/16'],
];

/** Call-center printout for one person: NT and the age on their own lines. */
export const CALL_CENTER_SINGLE: TextPage = [
  [82, 63, 'Name:'], [122, 63, 'JADEN EXAMPLEFORD'], [269, 63, 'Address:'], [322, 63, '629 S 23RD ST'],
  [322, 76, 'SOUTH BEND, IN 46615'],
  [82, 103, 'Phone:'], [122, 103, '(574) 555-0131'],
  [82, 143, 'Status:'], [122, 143, 'Lead Generated'], [269, 143, 'Date Added:'], [335, 143, '2025-09-15 05:57:25'],
  [82, 186, 'Notes:'],
  [82, 226, 'MOTHER AS BENEFICIARY'],
  [82, 239, 'NT'],
  [82, 252, '23'],
  [82, 266, 'PW COBALT'],
  [82, 279, 'SAMPLE MORTGAGE CO INC'],
  [82, 292, '201286'],
  [89, 319, '___________________________________________________________________________________'],
];
