// Private encrypted file storage (T0.5 / T0.6).
// Bytes live under config.storageDir ('storage/', gitignored) encrypted with AES-256-GCM; keys contain
// no PII ('{env}/files/{yyyy}/{mm}/{fileId}'); nothing is ever served statically. Browsers only get
// short-lived HMAC-signed links (GET /api/files/:token), issued after a per-role access check.
//
//   const file = storage.save({ kind: 'REGISTERED_PHOTO', data: req.file.buffer, uploadedBy: user.id });
//   storage.attach(file.id, { candidateId });                // inside your transaction
//   const { url, expiresAt } = storage.issueSignedUrl(file.id, req.user, { req });
//   storage.delete(file.id, 'RETENTION');                      // purge job (idempotent)

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Request } from 'express';
import type { FileKind, PurgeReason } from '../../../shared/enums';
import type { PermissionKey } from '../../../shared/permissions';
import { hasPermission } from '../../../shared/permissions';
import { campusDayRange } from '../../../shared/time';
import { audit } from './audit';
import { clock } from './clock';
import { config } from './config';
import { decryptBuffer, encryptBuffer, hmacSign, safeEqual, sha256Hex } from './crypto';
import { db } from './db';
import { ApiError } from './errors';
import { FILE_KIND_RULES, sniffContentType, stripImageMetadata } from './fileTypes';
import type { AuthUser } from './http';
import { getSettings } from './settings';

export interface StoredFileRow {
  id: string;
  kind: FileKind;
  candidate_id: string | null;
  verification_id: string | null;
  storage_key: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  encryption_key_id: string;
  uploaded_by: string;
  uploaded_at: string;
  attached_at: string | null;
  superseded_at: string | null;
  purge_after: string | null;
  purged_at: string | null;
  purge_reason: PurgeReason | null;
}

// ───────── backend (swappable for tests: e.g. a backend whose delete() throws) ─────────

export interface StorageBackend {
  write(key: string, data: Buffer): void;
  read(key: string): Buffer | null;
  /** Must succeed (no throw) when the object is already gone. */
  delete(key: string): void;
  exists(key: string): boolean;
}

export function localDiskBackend(root: () => string = () => config.storageDir): StorageBackend {
  const full = (key: string) => {
    const p = path.resolve(root(), key);
    if (!p.startsWith(path.resolve(root()))) throw new Error('Invalid storage key');
    return p;
  };
  return {
    write(key, data) {
      const p = full(key);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, data);
    },
    read(key) {
      const p = full(key);
      return existsSync(p) ? readFileSync(p) : null;
    },
    delete(key) {
      rmSync(full(key), { force: true });
    },
    exists(key) {
      return existsSync(full(key));
    },
  };
}

let backend: StorageBackend = localDiskBackend();

// ───────── upload / attach ─────────

export interface SaveFileInput {
  kind: FileKind;
  data: Buffer;
  uploadedBy: string;
  /** Optional: associate immediately (still "unattached" until attach() is called). */
  candidateId?: string | null;
  req?: Request;
}

/**
 * Validate (magic bytes, size), strip image metadata, encrypt and store a file; insert its stored_files row.
 * Throws 415 UNSUPPORTED_MEDIA_TYPE / 413 FILE_TOO_LARGE / 400 VALIDATION_ERROR (empty).
 * Inside a transaction the bytes are deleted again if it rolls back.
 */
function save(input: SaveFileInput): StoredFileRow {
  const rule = FILE_KIND_RULES[input.kind];
  if (!rule) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'kind' }, 'Unknown file kind');
  if (!input.data || input.data.length === 0) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'file' }, 'File is empty');
  if (input.data.length > rule.maxBytes) {
    throw new ApiError(413, 'FILE_TOO_LARGE', { maxBytes: rule.maxBytes, kind: input.kind });
  }
  const sniffed = sniffContentType(input.data);
  if (!sniffed || !rule.types.includes(sniffed)) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', { allowed: rule.types, detected: sniffed });
  }
  const clean = stripImageMetadata(input.data, sniffed);
  const id = randomUUID();
  const now = clock.now();
  const key = `${config.env}/files/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${id}`;
  const { data, keyId } = encryptBuffer(clean);
  backend.write(key, data);
  db.onRollback(() => backend.delete(key));
  try {
    db.run(
      `INSERT INTO stored_files (id, kind, candidate_id, storage_key, content_type, size_bytes, sha256, encryption_key_id, uploaded_by, uploaded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, input.kind, input.candidateId ?? null, key, sniffed, clean.length, sha256Hex(clean), keyId, input.uploadedBy, now.toISOString()],
    );
    audit.log(
      {
        action: 'FILE_UPLOADED',
        entityType: 'StoredFile',
        entityId: id,
        actorId: input.uploadedBy,
        candidateId: input.candidateId ?? null,
        details: { kind: input.kind, sizeBytes: clean.length, contentType: sniffed },
      },
      input.req,
    );
  } catch (err) {
    if (!db.inTransaction) backend.delete(key);
    throw err;
  }
  return get(id)!;
}

function get(fileId: string): StoredFileRow | undefined {
  return db.get<StoredFileRow>('SELECT * FROM stored_files WHERE id = ?', [fileId]);
}

/**
 * Link an uploaded file to its candidate and/or verification (call inside the owning module's transaction).
 * Checks: exists, not purged, not already attached elsewhere, GATE_* kinds need a verificationId.
 * Recomputes purge_after for the candidate.
 */
function attach(fileId: string, target: { candidateId: string; verificationId?: string | null }): StoredFileRow {
  const f = get(fileId);
  if (!f) throw ApiError.notFound('FILE_NOT_FOUND');
  if (f.purged_at) throw ApiError.gone('FILE_PURGED');
  if (f.attached_at && (f.candidate_id !== target.candidateId || (target.verificationId && f.verification_id !== target.verificationId))) {
    throw ApiError.conflict('FILE_ALREADY_ATTACHED');
  }
  if (f.kind.startsWith('GATE_') && !target.verificationId) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'verificationId' }, 'Gate files attach to a verification');
  }
  db.run('UPDATE stored_files SET candidate_id = ?, verification_id = ?, attached_at = COALESCE(attached_at, ?) WHERE id = ?', [
    target.candidateId,
    target.verificationId ?? null,
    clock.nowIso(),
    fileId,
  ]);
  recomputePurgeAfter(target.candidateId);
  return get(fileId)!;
}

/** Mark a replaced registered file as superseded: purge_after = now (purged at the next purge run). */
function supersede(fileId: string): void {
  const now = clock.nowIso();
  db.run('UPDATE stored_files SET superseded_at = COALESCE(superseded_at, ?), purge_after = ? WHERE id = ? AND purged_at IS NULL', [now, now, fileId]);
}

/**
 * purge_after for every live (attached, unpurged, not superseded) file of a candidate =
 * anchor + Settings.retention_days, where anchor = latest slot end over the candidate's non-cancelled
 * rounds, or the latest gate verification, falling back to the candidate's created_at.
 * (M6's purge job applies spec 06 §8 eligibility; purge_after is the precomputed hint.)
 */
export function recomputePurgeAfter(candidateId: string): void {
  const row = db.get<{ anchor: string | null }>(
    `SELECT MAX(x) AS anchor FROM (
       SELECT MAX(s.end_at) AS x FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
        WHERE r.candidate_id = :cid AND r.status <> 'CANCELLED'
       UNION ALL SELECT MAX(decided_at) FROM verifications WHERE candidate_id = :cid
       UNION ALL SELECT created_at FROM candidates WHERE id = :cid
     )`,
    { cid: candidateId },
  );
  if (!row?.anchor) return;
  const days = getSettings().retentionDays;
  const purgeAfter = new Date(new Date(row.anchor).getTime() + days * 86_400_000).toISOString();
  db.run(
    `UPDATE stored_files SET purge_after = ?
      WHERE candidate_id = ? AND attached_at IS NOT NULL AND purged_at IS NULL AND superseded_at IS NULL`,
    [purgeAfter, candidateId],
  );
}

// ───────── access control (spec 00 §5.5) ─────────

const KIND_PERMISSION: Record<FileKind, PermissionKey> = {
  REGISTERED_PHOTO: 'files.candidate.photo',
  REGISTERED_ID_DOCUMENT: 'files.candidate.id',
  GATE_LIVE_PHOTO: 'files.verification',
  GATE_ID_PHOTO: 'files.verification',
};

export type AccessDecision = { allowed: true } | { allowed: false; status: 403 | 404; reason: string };

function securityCandidateInScope(candidateId: string): boolean {
  const tz = getSettings().campusTimezone;
  const { start, end } = campusDayRange(clock.now(), tz);
  const row = db.get<{ ok: number }>(
    `SELECT 1 AS ok WHERE EXISTS (
        SELECT 1 FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
         WHERE r.candidate_id = :cid AND r.status <> 'CANCELLED' AND s.start_at >= :start AND s.start_at < :end)
      OR EXISTS (SELECT 1 FROM campus_visits v WHERE v.candidate_id = :cid AND v.checked_out_at IS NULL)`,
    { cid: candidateId, start: start.toISOString(), end: end.toISOString() },
  );
  return !!row;
}

/**
 * Can this user read this file? Role lacks the kind's permission → 403; outside the record scope → 404.
 *  HR: registered files of any candidate; gate files only of REJECTED verifications.
 *  SECURITY: candidates with a live round today (campus tz) or an open visit; plus gate files of
 *            verifications they created in the last 24 h.
 *  INTERVIEWER: registered photo only, for candidates with a round on one of their slots.
 *  ADMIN: nothing. Unattached files: uploader only.
 */
export function canAccess(user: AuthUser, file: StoredFileRow): AccessDecision {
  if (!user.active) return { allowed: false, status: 403, reason: 'INACTIVE' };
  if (!file.attached_at || !file.candidate_id) {
    return file.uploaded_by === user.id ? { allowed: true } : { allowed: false, status: 404, reason: 'UNATTACHED' };
  }
  if (!hasPermission(user.role, KIND_PERMISSION[file.kind])) return { allowed: false, status: 403, reason: 'ROLE' };
  const cid = file.candidate_id;
  const isGate = file.kind === 'GATE_LIVE_PHOTO' || file.kind === 'GATE_ID_PHOTO';
  switch (user.role) {
    case 'HR': {
      if (!isGate) return { allowed: true };
      const v = db.get<{ decision: string }>('SELECT decision FROM verifications WHERE id = ?', [file.verification_id]);
      return v?.decision === 'REJECTED' ? { allowed: true } : { allowed: false, status: 404, reason: 'NOT_A_REJECTION' };
    }
    case 'SECURITY': {
      if (securityCandidateInScope(cid)) return { allowed: true };
      if (isGate && file.verification_id) {
        const since = new Date(clock.now().getTime() - 86_400_000).toISOString();
        const own = db.get('SELECT 1 FROM verifications WHERE id = ? AND guard_id = ? AND decided_at >= ?', [file.verification_id, user.id, since]);
        if (own) return { allowed: true };
      }
      return { allowed: false, status: 404, reason: 'OUT_OF_SCOPE' };
    }
    case 'INTERVIEWER': {
      const assigned = db.get(
        `SELECT 1 FROM interview_rounds r JOIN slots s ON s.id = r.slot_id WHERE r.candidate_id = ? AND s.interviewer_id = ?`,
        [cid, user.id],
      );
      return assigned ? { allowed: true } : { allowed: false, status: 404, reason: 'NOT_ASSIGNED' };
    }
    default:
      return { allowed: false, status: 403, reason: 'ROLE' };
  }
}

// ───────── signed links ─────────

export interface SignedUrl {
  url: string;
  expiresAt: string;
  contentType: string;
}

function makeToken(fileId: string, expEpochSec: number): string {
  const body = Buffer.from(`${fileId}:${expEpochSec}`).toString('base64url');
  return `${body}.${hmacSign(`file:${body}`)}`;
}

/** Verify a signed-link token → fileId. Throws 403 LINK_INVALID / LINK_EXPIRED. */
export function verifyFileToken(token: string): string {
  const [body, sig] = token.split('.');
  if (!body || !sig || !safeEqual(sig, hmacSign(`file:${body}`))) throw new ApiError(403, 'LINK_INVALID', null, 'Invalid link.');
  const [fileId, exp] = Buffer.from(body, 'base64url').toString('utf8').split(':');
  if (!fileId || !exp || Number(exp) * 1000 <= clock.now().getTime()) throw new ApiError(403, 'LINK_EXPIRED');
  return fileId;
}

/**
 * Issue a short-lived link (TTL = Settings.signed_url_ttl_seconds, default 300 s) after canAccess().
 * Throws 404 FILE_NOT_FOUND (also for out-of-scope), 403 FORBIDDEN, 410 FILE_PURGED.
 * Audits FILE_LINK_ISSUED / FILE_ACCESS_DENIED (pass `req` for request id / ip).
 * The URL is relative ('/api/files/<token>') — same origin as the SPA.
 */
function issueSignedUrl(fileId: string, user: AuthUser, opts: { req?: Request; ttlSeconds?: number; audit?: boolean } = {}): SignedUrl {
  const file = get(fileId);
  const doAudit = opts.audit !== false;
  if (!file) throw ApiError.notFound('FILE_NOT_FOUND');
  const decision = canAccess(user, file);
  if (!decision.allowed) {
    if (doAudit) {
      audit.log(
        { action: 'FILE_ACCESS_DENIED', entityType: 'StoredFile', entityId: file.id, actorId: user.id, actorRole: user.role, candidateId: file.candidate_id, details: { kind: file.kind, reason: decision.reason } },
        opts.req,
      );
    }
    throw decision.status === 403 ? ApiError.forbidden('FORBIDDEN') : ApiError.notFound('FILE_NOT_FOUND');
  }
  if (file.purged_at) throw ApiError.gone('FILE_PURGED', { purgedAt: file.purged_at, reason: file.purge_reason });
  const ttl = opts.ttlSeconds ?? getSettings().signedUrlTtlSeconds;
  const exp = Math.floor(clock.now().getTime() / 1000) + ttl;
  if (doAudit) {
    audit.log(
      { action: 'FILE_LINK_ISSUED', entityType: 'StoredFile', entityId: file.id, actorId: user.id, actorRole: user.role, candidateId: file.candidate_id, details: { kind: file.kind } },
      opts.req,
    );
  }
  return { url: `/api/files/${makeToken(file.id, exp)}`, expiresAt: new Date(exp * 1000).toISOString(), contentType: file.content_type };
}

/** Decrypted bytes of a file. Throws 404 FILE_NOT_FOUND / 410 FILE_PURGED. Callers must have checked access. */
function read(fileId: string): { data: Buffer; contentType: string; file: StoredFileRow } {
  const file = get(fileId);
  if (!file) throw ApiError.notFound('FILE_NOT_FOUND');
  if (file.purged_at) throw ApiError.gone('FILE_PURGED', { purgedAt: file.purged_at });
  const raw = backend.read(file.storage_key);
  if (!raw) throw ApiError.gone('FILE_PURGED', { purgedAt: null }, 'File bytes are missing.');
  return { data: decryptBuffer(raw), contentType: file.content_type, file };
}

/** Raw (still encrypted) bytes as stored — for tests proving encryption at rest. */
function readRaw(fileId: string): Buffer | null {
  const file = get(fileId);
  return file ? backend.read(file.storage_key) : null;
}

// ───────── purge ─────────

export interface DeleteResult {
  deleted: boolean;
  alreadyPurged?: boolean;
  skipped?: 'OPEN_VISIT';
}

/**
 * Delete a file's bytes and mark the row purged (purged_at, purge_reason). Idempotent: an already-purged
 * or missing object counts as success. Rows are kept. For RETENTION, refuses while the candidate has an
 * open campus visit. Sets candidates.files_purged_at when the candidate's registered photo and ID are gone.
 * Does NOT audit — the caller (M6 purge job) writes FILES_PURGED / RETENTION_FILE_PURGED.
 * Throws if the backend delete fails (the row is then left unmarked so the next run retries).
 */
function deleteFile(fileId: string, reason: PurgeReason = 'RETENTION'): DeleteResult {
  const file = get(fileId);
  if (!file) throw ApiError.notFound('FILE_NOT_FOUND');
  if (file.purged_at) return { deleted: false, alreadyPurged: true };
  if (reason === 'RETENTION' && file.candidate_id) {
    const open = db.get('SELECT 1 FROM campus_visits WHERE candidate_id = ? AND checked_out_at IS NULL', [file.candidate_id]);
    if (open) return { deleted: false, skipped: 'OPEN_VISIT' };
  }
  backend.delete(file.storage_key); // delete before marking: a crash means a harmless re-delete
  const now = clock.nowIso();
  db.transaction(() => {
    db.run('UPDATE stored_files SET purged_at = ?, purge_reason = ? WHERE id = ? AND purged_at IS NULL', [now, reason, fileId]);
    if (file.candidate_id) {
      const remaining = db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM stored_files f JOIN candidates c ON c.id = f.candidate_id
          WHERE c.id = ? AND f.purged_at IS NULL AND f.id IN (c.registered_photo_file_id, c.id_document_file_id)`,
        [file.candidate_id],
      );
      if (remaining && remaining.n === 0) {
        db.run('UPDATE candidates SET files_purged_at = COALESCE(files_purged_at, ?) WHERE id = ?', [now, file.candidate_id]);
      }
    }
  });
  return { deleted: true };
}

export const storage = {
  save,
  get,
  attach,
  supersede,
  recomputePurgeAfter,
  canAccess,
  issueSignedUrl,
  verifyToken: verifyFileToken,
  read,
  readRaw,
  delete: deleteFile,
  /** Swap the byte store (tests). Returns the previous backend. */
  setBackend(b: StorageBackend): StorageBackend {
    const prev = backend;
    backend = b;
    return prev;
  },
  resetBackend(): void {
    backend = localDiskBackend();
  },
};
