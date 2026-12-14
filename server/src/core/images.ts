// Synthetic placeholder images (PNG) for seed data and tests — never photos of real people.
import { crc32, deflateSync } from 'node:zlib';

type RGB = [number, number, number];

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

/** Encode an RGB pixel function as a PNG. */
export function makePng(width: number, height: number, pixel: (x: number, y: number) => RGB): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function hueColor(seed: string): RGB {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) % 360;
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (0.55 - 0.35 * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

/** Generic avatar (silhouette on a colour derived from `seed`). 240×240. */
export function placeholderAvatarPng(seed = 'x'): Buffer {
  const bg = hueColor(seed);
  return makePng(240, 240, (x, y) => {
    const head = (x - 120) ** 2 + (y - 95) ** 2 < 45 ** 2;
    const body = (x - 120) ** 2 / 85 ** 2 + (y - 235) ** 2 / 90 ** 2 < 1;
    return head || body ? [240, 240, 245] : bg;
  });
}

/** "SAMPLE ID" style card. 320×200. */
export function placeholderIdCardPng(seed = 'x'): Buffer {
  const accent = hueColor(seed + 'id');
  return makePng(320, 200, (x, y) => {
    if (x < 4 || y < 4 || x > 315 || y > 195) return [60, 60, 70];
    if (y < 40) return accent;
    if (x > 20 && x < 110 && y > 60 && y < 170) return [200, 205, 215];
    if (x > 130 && x < 290 && [70, 95, 120, 145].some((l) => y > l && y < l + 10)) return [150, 155, 165];
    return [248, 248, 250];
  });
}

/** Minimal valid one-page PDF (for ID-document tests). */
export function placeholderPdf(): Buffer {
  return Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  );
}
