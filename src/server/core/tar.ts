import fs from 'node:fs';
import path from 'node:path';
import { createGunzip } from 'node:zlib';

// Unpacks a .tar.gz into a folder. The LanceroCRM folder updates itself with these (Node has gzip but no tar or zip).
// Reads what GNU tar writes: plain files and folders, with long names as pax ("x") or GNU ("L") headers. Links and
// anything else are skipped, and a name that would land outside the folder stops it.

const BLOCK = 512;

function field(h: Buffer, start: number, len: number): string {
  const s = h.subarray(start, start + len);
  const end = s.indexOf(0);
  return s.subarray(0, end < 0 ? len : end).toString('utf8');
}

function octal(h: Buffer, start: number, len: number): number {
  // GNU tar writes sizes over 8 GB in base 256; nothing here is that big.
  if (h[start]! & 0x80) throw new Error('a file in the update is too big');
  return parseInt(field(h, start, len).trim() || '0', 8);
}

/** The path= entry of a pax header, if it has one. */
function paxPath(data: Buffer): string | null {
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(data.subarray(i, sp).toString('utf8'), 10);
    if (!len) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (rec.slice(0, eq) === 'path') return rec.slice(eq + 1);
    i += len;
  }
  return null;
}

/** Reads exactly `n` bytes at a time from a stream of chunks. */
class Reader {
  private chunks: Buffer[] = [];
  private have = 0;
  constructor(private it: AsyncIterator<Buffer>) {}
  async read(n: number): Promise<Buffer | null> {
    while (this.have < n) {
      const r = await this.it.next();
      if (r.done) return null;
      this.chunks.push(r.value);
      this.have += r.value.length;
    }
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.have = rest.length;
    return out;
  }
}

/** Unpacks `file` (a .tar.gz) into `dest`, which is made if needed. Returns how many files it wrote. */
export async function extractTarGz(file: string, dest: string): Promise<number> {
  fs.mkdirSync(dest, { recursive: true });
  const root = path.resolve(dest);
  const stream = fs.createReadStream(file).pipe(createGunzip());
  const r = new Reader(stream[Symbol.asyncIterator]());
  let longName: string | null = null;
  let files = 0;
  const target = (name: string) => {
    const to = path.resolve(root, name);
    if (to !== root && !to.startsWith(root + path.sep)) throw new Error(`the update has a file outside its folder (${name})`);
    return to;
  };
  try {
    for (;;) {
      const h = await r.read(BLOCK);
      if (!h) throw new Error('the update file is cut short');
      if (h.every((b) => b === 0)) break; // the end
      const size = octal(h, 124, 12);
      const type = String.fromCharCode(h[156] || 0x30);
      const prefix = field(h, 345, 155);
      const name = longName ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
      longName = null;
      const data = await r.read(Math.ceil(size / BLOCK) * BLOCK);
      if (!data) throw new Error('the update file is cut short');
      const body = data.subarray(0, size);
      if (type === 'x') longName = paxPath(body);
      else if (type === 'L') longName = body.toString('utf8').replace(/\0+$/, '');
      else if (type === '5') fs.mkdirSync(target(name), { recursive: true });
      else if (type === '0' || type === '7') {
        const to = target(name);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        // Keep "can run" (the node program); the rest is the usual rw-r--r--.
        fs.writeFileSync(to, body, { mode: octal(h, 100, 8) & 0o111 ? 0o755 : 0o644 });
        files++;
      }
      // Global pax headers, links and devices: nothing the update needs.
    }
  } finally {
    stream.destroy();
  }
  return files;
}
