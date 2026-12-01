import { PDFDocument } from 'pdf-lib';

// Screenshots and photos of leads (say, from another agent's phone) are imported as a lead PDF with one image per
// page, so they go through the same draft, AI reading and review as any scanned lead page: one image, one lead.

/** Files picked or dropped on Import that are read as images. HEIC is listed so it gets a clear message, not "left out". */
export const IMAGE_FILE = /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i;

/** An image as PNG or JPEG bytes, the two kinds a PDF can hold as they are. */
export interface PageImage {
  bytes: Uint8Array;
  type: 'png' | 'jpg';
}

/** Each image pixel is one dot at this resolution, so a reader that draws the page at 150 dpi sees the image at its own size. */
export const IMAGE_DPI = 150;

/** One page per image, each page the image's own size, in the order given. */
export async function imagesToPdf(images: PageImage[]): Promise<Uint8Array> {
  if (!images.length) throw new Error('no images to put in the PDF');
  const doc = await PDFDocument.create();
  for (const img of images) {
    const embedded = img.type === 'png' ? await doc.embedPng(img.bytes) : await doc.embedJpg(img.bytes);
    const scale = 72 / IMAGE_DPI;
    const w = embedded.width * scale;
    const h = embedded.height * scale;
    doc.addPage([w, h]).drawImage(embedded, { x: 0, y: 0, width: w, height: h });
  }
  return doc.save();
}

/** The PDF's name: the folder the screenshots were in, else "Screenshots" and the day. */
export function screenshotsPdfName(folder: string | null, day: string): string {
  return folder ? `${folder} screenshots.pdf` : `Screenshots ${day}.pdf`;
}
