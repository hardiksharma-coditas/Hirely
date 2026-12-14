// Content sniffing by magic bytes + metadata (EXIF/GPS/XMP) stripping for JPEG, PNG and WebP.
// Hand-rolled (no image library) — it removes metadata containers, it does not re-encode pixels.

import type { FileKind } from '../../../shared/enums';

export type SniffedType = 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf' | 'image/gif' | 'image/heic' | null;

export function sniffContentType(buf: Buffer): SniffedType {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  if (buf.length >= 4 && buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp' && /^(heic|heix|hevc|mif1|msf1)$/.test(buf.toString('ascii', 8, 12))) return 'image/heic';
  return null;
}

export interface KindRule {
  types: readonly string[];
  maxBytes: number;
}

const MB = 1024 * 1024;
const IMAGES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/** Accepted uploads per kind (spec 00 §5.3). */
export const FILE_KIND_RULES: Record<FileKind, KindRule> = {
  REGISTERED_PHOTO: { types: IMAGES, maxBytes: 5 * MB },
  REGISTERED_ID_DOCUMENT: { types: [...IMAGES, 'application/pdf'], maxBytes: 10 * MB },
  GATE_LIVE_PHOTO: { types: IMAGES, maxBytes: 5 * MB },
  GATE_ID_PHOTO: { types: IMAGES, maxBytes: 5 * MB },
};

/** Largest allowed file of any kind — use as the multer fileSize limit. */
export const MAX_UPLOAD_BYTES = 10 * MB;

function stripJpeg(buf: Buffer): Buffer {
  const out: Buffer[] = [buf.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return buf; // malformed — leave untouched
    const marker = buf[i + 1];
    if (marker === 0xda) {
      out.push(buf.subarray(i)); // start of scan: copy the rest verbatim
      return Buffer.concat(out);
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push(buf.subarray(i, i + 2));
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    const seg = buf.subarray(i, i + 2 + len);
    // APP1 (EXIF/XMP), APP13 (IPTC/Photoshop), COM (comments) are dropped; APP0/APP2 (JFIF/ICC) kept.
    if (marker !== 0xe1 && marker !== 0xed && marker !== 0xfe) out.push(seg);
    i += 2 + len;
  }
  return Buffer.concat(out);
}

function stripPng(buf: Buffer): Buffer {
  const drop = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME']);
  const out: Buffer[] = [buf.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('ascii', i + 4, i + 8);
    const end = i + 12 + len;
    if (!drop.has(type)) out.push(buf.subarray(i, end));
    i = end;
    if (type === 'IEND') break;
  }
  return Buffer.concat(out);
}

function stripWebp(buf: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let i = 12;
  while (i + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', i, i + 4);
    const size = buf.readUInt32LE(i + 4);
    const end = i + 8 + size + (size % 2);
    let chunk = Buffer.from(buf.subarray(i, Math.min(end, buf.length)));
    if (fourcc === 'VP8X' && chunk.length > 8) chunk[8] &= ~(0x08 | 0x04); // clear EXIF + XMP flags
    if (fourcc !== 'EXIF' && fourcc !== 'XMP ') chunks.push(chunk);
    i = end;
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, body]);
}

/** Remove EXIF/GPS/XMP/comment metadata from an image. PDFs and unknown types are returned unchanged. */
export function stripImageMetadata(buf: Buffer, contentType: string): Buffer {
  try {
    if (contentType === 'image/jpeg') return stripJpeg(buf);
    if (contentType === 'image/png') return stripPng(buf);
    if (contentType === 'image/webp') return stripWebp(buf);
  } catch {
    // fall through: a parse problem never blocks the upload, the bytes stay encrypted anyway
  }
  return buf;
}
