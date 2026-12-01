import { describe, it, expect } from 'vitest';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { tempDb } from '../helpers.js';
import { imagesToPdf, screenshotsPdfName, IMAGE_DPI, IMAGE_FILE } from '../../src/shared/imagePdf.js';
import { createPdfDraft, DraftWorker, getDraftView } from '../../src/server/domain/drafts.js';
import { Secrets } from '../../src/server/ai/settings.js';
import type { PageReader } from '../../src/server/ai/readers.js';

/** A plain grey RGB PNG of the given size, made by hand so the test needs no image library. */
function png(width: number, height: number): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x80)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('screenshots as a lead PDF', () => {
  it('makes one page per image, each the image size at 150 dpi, in order', async () => {
    const pdf = await imagesToPdf([{ bytes: png(300, 600), type: 'png' }, { bytes: png(150, 75), type: 'png' }]);
    const doc = await PDFDocument.load(pdf);
    const scale = 72 / IMAGE_DPI;
    expect(doc.getPages().map((p) => [p.getWidth(), p.getHeight()])).toEqual([[300 * scale, 600 * scale], [150 * scale, 75 * scale]]);
    await expect(imagesToPdf([])).rejects.toThrow(/no images/);
  });

  it('names the PDF after the folder, else the day, and knows image files', () => {
    expect(screenshotsPdfName('From Mike', '2026-12-01')).toBe('From Mike screenshots.pdf');
    expect(screenshotsPdfName(null, '2026-12-01')).toBe('Screenshots 2026-12-01.pdf');
    expect(['a.PNG', 'b.jpeg', 'c.webp', 'd.heic'].every((n) => IMAGE_FILE.test(n))).toBe(true);
    expect(['a.pdf', 'b.csv'].some((n) => IMAGE_FILE.test(n))).toBe(false);
  });

  it('imports through the usual draft: every screenshot is read by the AI as one lead', async () => {
    const { c, db } = tempDb();
    const worker = new DraftWorker(db, Secrets.inDataDir(c.dataDir));
    let n = 0;
    const reader: PageReader = {
      name: 'ai:fake:test',
      async read() {
        n++;
        return {
          extractor: 'ai:fake:test',
          cost_usd: null,
          answer: {
            is_lead: true, layout: 'crm_notes', turn: '0',
            fields: {
              full_name: `Pat Screenshot${n}`, coborrower: null, coborrower_age: null, coborrower_dob: null, coborrower_gender: null,
              age: '50', dob: null, lender: null, loan_amount: null, address: `${n} Main St`, city: 'Fort Wayne', state: 'IN', zip: '46809',
              county: null, source_lead_id: null, callin_date: null, phone: `(260) 555-010${n}`, email: null, passphrase: null, comments: null,
            },
            details: [], other_phones: [], uncertain: [], notes: null,
          },
        };
      },
    };
    worker.readerOverride = reader;
    const pdf = await imagesToPdf([1, 2, 3].map(() => ({ bytes: png(120, 260), type: 'png' as const })));
    const { id } = createPdfDraft(db, c.importsDir, { fileName: 'Screenshots 2026-12-01.pdf', bytes: Buffer.from(pdf) });
    await worker.run(id);
    const v = getDraftView(db, id);
    expect(n).toBe(3);
    expect(v.progress).toMatchObject({ total: 3, ai_total: 3, ai_done: 3, ai_failed: 0 });
    expect(v.rows.map((r) => [r.page, r.extractor, r.name])).toEqual([
      [1, 'ai:fake:test', 'Pat Screenshot1'],
      [2, 'ai:fake:test', 'Pat Screenshot2'],
      [3, 'ai:fake:test', 'Pat Screenshot3'],
    ]);
  });
});
