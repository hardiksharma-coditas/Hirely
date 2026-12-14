// Encryption at rest (T0.6). AES-256-GCM with a random 12-byte nonce per value and a key-version
// prefix so keys can rotate. Keys come from config (env / .env), never from the DB or the repo.
//
// PII columns:  encryptField('a@b.com') → 'v1:<base64(iv|tag|ciphertext)>'; decryptField(v) → plaintext
// Blind index:  blindIndex('A@B.com ') → hex HMAC-SHA256 of the normalised value (lookups / duplicates)
// Files:        encryptBuffer(buf) / decryptBuffer(buf) — binary envelope used by core/storage.ts

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from './config';

const ALG = 'aes-256-gcm';

function keyFor(purpose: 'pii' | 'file', version: string): Buffer {
  if (version !== config.keys.version) {
    // Rotation hook: map old versions to old keys here (e.g. from PII_ENCRYPTION_KEY_V0).
    throw new Error(`Unknown encryption key version ${version}`);
  }
  return purpose === 'pii' ? config.keys.piiEncryption : config.keys.fileEncryption;
}

function seal(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALG, key, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

function open(key: Buffer, sealed: Buffer): Buffer {
  const iv = sealed.subarray(0, 12);
  const tag = sealed.subarray(12, 28);
  const ct = sealed.subarray(28);
  const decipher = createDecipheriv(ALG, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/** Encrypt a PII string for a *_enc column. null/undefined pass through as null. */
export function encryptField(value: string): string;
export function encryptField(value: string | null | undefined): string | null;
export function encryptField(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const v = config.keys.version;
  return `${v}:${seal(keyFor('pii', v), Buffer.from(value, 'utf8')).toString('base64')}`;
}

/** Decrypt a *_enc column value. Throws if tampered with. */
export function decryptField(value: string): string;
export function decryptField(value: string | null | undefined): string | null;
export function decryptField(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const idx = value.indexOf(':');
  if (idx < 1) throw new Error('Malformed encrypted field');
  const version = value.slice(0, idx);
  return open(keyFor('pii', version), Buffer.from(value.slice(idx + 1), 'base64')).toString('utf8');
}

/** Normalisation used before blind-indexing: trim + lower-case. Phones should be E.164 first. */
export function normaliseForIndex(value: string): string {
  return value.trim().toLowerCase();
}

/** Blind index (HMAC-SHA256, hex) for exact-match lookup of an encrypted column. */
export function blindIndex(value: string): string {
  return createHmac('sha256', config.keys.blindIndex).update(normaliseForIndex(value)).digest('hex');
}

/** File envelope: 'ENC1' | keyVersionLen(1) | keyVersion | iv | tag | ciphertext. */
const FILE_MAGIC = Buffer.from('ENC1');

export function encryptBuffer(plaintext: Buffer): { data: Buffer; keyId: string } {
  const v = config.keys.version;
  const vb = Buffer.from(v, 'utf8');
  const sealed = seal(keyFor('file', v), plaintext);
  return { data: Buffer.concat([FILE_MAGIC, Buffer.from([vb.length]), vb, sealed]), keyId: `local-aes-256-gcm:${v}` };
}

export function decryptBuffer(data: Buffer): Buffer {
  if (!data.subarray(0, 4).equals(FILE_MAGIC)) throw new Error('Not an encrypted file');
  const vlen = data[4];
  const version = data.subarray(5, 5 + vlen).toString('utf8');
  return open(keyFor('file', version), data.subarray(5 + vlen));
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** HMAC-SHA256 (base64url) with the URL-signing secret — used for signed URLs and CSRF tokens. */
export function hmacSign(value: string): string {
  return createHmac('sha256', config.keys.urlSigning).update(value).digest('base64url');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** URL-safe random token (default 32 bytes = 256 bits). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
