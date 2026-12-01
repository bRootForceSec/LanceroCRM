import { IMAGE_FILE, imagesToPdf, screenshotsPdfName, type PageImage } from '../shared/imagePdf';
import { ymd } from './when';
import type { PickedFile } from './pages/BulkImport';

// Turns screenshots picked on Import into lead PDFs (one image per page, so one lead per screenshot).
// Images in the same folder make one PDF, named after the folder; loose images make one "Screenshots <day>" PDF.

export const isImage = (f: File) => IMAGE_FILE.test(f.name) || (f.type.startsWith('image/') && !/\.pdf$/i.test(f.name));

/** PNG and JPEG go in as they are; anything else the browser can open (WebP, GIF, BMP) is drawn and saved as PNG. */
async function pageImage(f: File): Promise<PageImage> {
  if (f.type === 'image/png' || /\.png$/i.test(f.name)) return { bytes: new Uint8Array(await f.arrayBuffer()), type: 'png' };
  if (f.type === 'image/jpeg' || /\.jpe?g$/i.test(f.name)) return { bytes: new Uint8Array(await f.arrayBuffer()), type: 'jpg' };
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(f);
  } catch {
    throw new Error(
      /\.hei[cf]$/i.test(f.name)
        ? `${f.name} is an iPhone photo (HEIC), which this app can't open. Ask for a screenshot instead, or save it as JPG or PNG.`
        : `${f.name} couldn't be opened as an image.`,
    );
  }
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
  bitmap.close();
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
  if (!blob) throw new Error(`${f.name} couldn't be turned into a page.`);
  return { bytes: new Uint8Array(await blob.arrayBuffer()), type: 'png' };
}

const folderOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Swaps the images in what was picked for one PDF per folder; other files are left as they are. */
export async function screenshotsToPdfs(picked: PickedFile[]): Promise<{ files: PickedFile[]; images: number }> {
  const groups = new Map<string, PickedFile[]>();
  const rest: PickedFile[] = [];
  for (const p of picked) {
    if (p.file.name.startsWith('.') || !isImage(p.file)) rest.push(p);
    else groups.set(folderOf(p.path), [...(groups.get(folderOf(p.path)) ?? []), p]);
  }
  let images = 0;
  for (const [folder, list] of groups) {
    list.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    const pages = await Promise.all(list.map((p) => pageImage(p.file)));
    const pdf = await imagesToPdf(pages);
    const name = screenshotsPdfName(folder ? folder.slice(folder.lastIndexOf('/') + 1) : null, ymd(new Date()));
    const file = new File([pdf as BlobPart], name, { type: 'application/pdf', lastModified: Math.max(...list.map((p) => p.file.lastModified || 0)) || Date.now() });
    rest.push({ file, path: folder ? `${folder}/${name}` : name });
    images += list.length;
  }
  return { files: rest, images };
}
