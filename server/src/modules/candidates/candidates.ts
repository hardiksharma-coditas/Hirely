// M3 candidate service: create / edit / replace files / consent / list (T3.1, T3.2, T3.7).
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { imageSize } from 'image-size';
import {
  ApiError,
  audit,
  blindIndex,
  campusDayRange,
  clock,
  db,
  decryptField,
  encryptField,
  getConsentText,
  getSettings,
  sniffContentType,
  storage,
  type AuthUser,
  type ConsentScope,
  type FileKind,
  type IdDocumentType,
} from '../../core';
import {
  candidateDetail,
  fieldError,
  normalisePhone,
  requireCandidate,
  requireMaskedAadhaar,
  type CandidateDbRow,
  type ConsentInput,
} from './common';
import { cancelRound } from './service';

export interface UploadedFile {
  buffer: Buffer;
  originalname?: string;
  size?: number;
}

export const MIN_PHOTO_PX = 200;

/** Photo must be at least 200×200 (spec 03 §6.2). Only checked for decodable images; type errors come from storage.save. */
function checkPhotoDimensions(buf: Buffer): void {
  const t = sniffContentType(buf);
  if (t !== 'image/jpeg' && t !== 'image/png' && t !== 'image/webp') return;
  let dims: { width?: number; height?: number } | null = null;
  try {
    dims = imageSize(buf);
  } catch {
    dims = null;
  }
  if (dims?.width && dims?.height && (dims.width < MIN_PHOTO_PX || dims.height < MIN_PHOTO_PX)) {
    throw ApiError.unprocessable('PHOTO_TOO_SMALL', { minPx: MIN_PHOTO_PX, width: dims.width, height: dims.height }, `The photo must be at least ${MIN_PHOTO_PX}×${MIN_PHOTO_PX} pixels.`);
  }
}

/** Password-protected PDFs are rejected (spec 03 §6.2). */
function checkPdf(buf: Buffer): void {
  if (sniffContentType(buf) !== 'application/pdf') return;
  if (buf.includes('/Encrypt')) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', { reason: 'PDF_ENCRYPTED' }, 'Password-protected PDFs are not accepted.');
  }
}

function findDuplicates(email: string, phone: string, excludeId?: string): string[] {
  return db
    .all<{ id: string }>('SELECT id FROM candidates WHERE (email_hash = ? OR phone_hash = ?) AND id <> ? ORDER BY created_at', [
      blindIndex(email),
      blindIndex(phone),
      excludeId ?? '',
    ])
    .map((r) => r.id);
}

function hasOpenVisit(candidateId: string): boolean {
  return !!db.get('SELECT 1 FROM campus_visits WHERE candidate_id = ? AND checked_out_at IS NULL', [candidateId]);
}

function insertConsent(candidateId: string, consent: ConsentInput, scope: ConsentScope, user: AuthUser, idType: IdDocumentType, req?: Request): string {
  const text = getConsentText(consent.consentTextVersion, { idType: idType.replace(/_/g, ' ') });
  const id = randomUUID();
  const now = clock.nowIso();
  db.run(
    `INSERT INTO consents (id, candidate_id, consent_text_version, consent_text_sha256, scope, method, note, captured_by, captured_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, candidateId, text.version, text.sha256, scope, consent.method, consent.note ?? null, user.id, now, now],
  );
  db.run('UPDATE candidates SET current_consent_id = ? WHERE id = ?', [id, candidateId]);
  audit.log(
    {
      actorId: user.id,
      action: 'CONSENT_RECORDED',
      entityType: 'Consent',
      entityId: id,
      candidateId,
      details: { version: text.version, scope, method: consent.method },
    },
    req,
  );
  return id;
}

// ───────── create ─────────

export interface CreateCandidateInput {
  name: string;
  email: string;
  phone: string;
  position: string;
  idDocumentType: IdDocumentType;
  idDocumentTypeOther?: string | null;
  consent: ConsentInput;
  confirmDuplicate?: boolean;
  photo?: UploadedFile;
  idDocument?: UploadedFile;
}

export function createCandidate(input: CreateCandidateInput, user: AuthUser, req?: Request) {
  if (!input.photo) throw fieldError('photo', 'A photo is required.');
  if (!input.idDocument) throw fieldError('idDocument', 'An ID document is required.');
  requireMaskedAadhaar(input.idDocumentType, input.consent);
  checkPhotoDimensions(input.photo.buffer);
  checkPdf(input.idDocument.buffer);
  const dupes = findDuplicates(input.email, input.phone);
  if (dupes.length && !input.confirmDuplicate) {
    throw ApiError.conflict('POSSIBLE_DUPLICATE', { candidateIds: dupes }, 'A candidate with the same email or phone already exists.');
  }
  const id = db.transaction(() => {
    const id = randomUUID();
    const now = clock.nowIso();
    db.run(
      `INSERT INTO candidates (id, full_name, email_enc, email_hash, phone_enc, phone_hash, phone_last4, position,
         id_document_type, id_document_type_other, state, state_computed_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNSCHEDULED', ?, ?, ?, ?)`,
      [
        id,
        input.name,
        encryptField(input.email),
        blindIndex(input.email),
        encryptField(input.phone),
        blindIndex(input.phone),
        input.phone.replace(/\D/g, '').slice(-4),
        input.position,
        input.idDocumentType,
        input.idDocumentTypeOther ?? null,
        now,
        user.id,
        now,
        now,
      ],
    );
    audit.log(
      {
        actorId: user.id,
        action: 'CANDIDATE_CREATED',
        entityType: 'Candidate',
        entityId: id,
        candidateId: id,
        summary: `Candidate created: ${input.name}`,
        details: { duplicateConfirmed: dupes.length > 0, idDocumentType: input.idDocumentType },
      },
      req,
    );
    // Consent first (spec 00 §5.6: current_consent_id must be set before any file is attached).
    insertConsent(id, input.consent, 'PHOTO_AND_ID', user, input.idDocumentType, req);
    const photo = storage.save({ kind: 'REGISTERED_PHOTO', data: input.photo!.buffer, uploadedBy: user.id, candidateId: id, req });
    const doc = storage.save({ kind: 'REGISTERED_ID_DOCUMENT', data: input.idDocument!.buffer, uploadedBy: user.id, candidateId: id, req });
    db.run('UPDATE candidates SET registered_photo_file_id = ?, id_document_file_id = ? WHERE id = ?', [photo.id, doc.id, id]);
    storage.attach(photo.id, { candidateId: id });
    storage.attach(doc.id, { candidateId: id });
    return id;
  });
  return candidateDetail(id);
}

// ───────── profile edit ─────────

export interface PatchCandidateInput {
  name?: string;
  email?: string;
  phone?: string;
  position?: string;
  idDocumentType?: IdDocumentType;
  idDocumentTypeOther?: string | null;
  confirmDuplicate?: boolean;
  version: number;
}

export function updateCandidate(id: string, input: PatchCandidateInput, user: AuthUser, req?: Request) {
  const c = requireCandidate(id);
  const patch: Record<string, unknown> = {};
  const changed: string[] = [];
  if (input.name !== undefined && input.name !== c.full_name) (patch.full_name = input.name), changed.push('name');
  if (input.position !== undefined && input.position !== c.position) (patch.position = input.position), changed.push('position');
  if (input.email !== undefined && blindIndex(input.email) !== c.email_hash) {
    patch.email_enc = encryptField(input.email);
    patch.email_hash = blindIndex(input.email);
    changed.push('email');
  }
  if (input.phone !== undefined && blindIndex(input.phone) !== c.phone_hash) {
    patch.phone_enc = encryptField(input.phone);
    patch.phone_hash = blindIndex(input.phone);
    patch.phone_last4 = input.phone.replace(/\D/g, '').slice(-4);
    changed.push('phone');
  }
  if (input.idDocumentType !== undefined) {
    const other = input.idDocumentType === 'OTHER' ? (input.idDocumentTypeOther ?? c.id_document_type_other) : null;
    if (input.idDocumentType === 'OTHER' && !other) throw fieldError('idDocumentTypeOther', 'Describe the ID type when "Other" is selected.');
    if (input.idDocumentType !== c.id_document_type || other !== c.id_document_type_other) {
      patch.id_document_type = input.idDocumentType;
      patch.id_document_type_other = other;
      changed.push('idDocumentType');
    }
  }
  if (changed.includes('email') || changed.includes('phone')) {
    const dupes = db
      .all<{ id: string }>('SELECT id FROM candidates WHERE id <> ? AND (email_hash = ? OR phone_hash = ?)', [
        id,
        changed.includes('email') ? patch.email_hash as string : '-',
        changed.includes('phone') ? patch.phone_hash as string : '-',
      ])
      .map((r) => r.id);
    if (dupes.length && !input.confirmDuplicate) {
      throw ApiError.conflict('POSSIBLE_DUPLICATE', { candidateIds: dupes }, 'A candidate with the same email or phone already exists.');
    }
  }
  db.transaction(() => {
    if (c.version !== input.version) throw ApiError.conflict('VERSION_CONFLICT', { currentVersion: c.version });
    if (changed.length === 0) return;
    const now = clock.nowIso();
    const res = db.run(
      `UPDATE candidates SET ${Object.keys(patch).map((k) => `${k} = :${k}`).join(', ')}, updated_at = :now, version = version + 1
        WHERE id = :id AND version = :version`,
      { ...(patch as Record<string, string | null>), now, id, version: input.version },
    );
    if (res.changes !== 1) throw ApiError.conflict('VERSION_CONFLICT');
    audit.log(
      { actorId: user.id, action: 'CANDIDATE_UPDATED', entityType: 'Candidate', entityId: id, candidateId: id, details: { fields: changed } },
      req,
    );
  });
  return candidateDetail(id);
}

// ───────── file replacement ─────────

export function replaceFile(
  id: string,
  which: 'photo' | 'idDocument',
  args: {
    file?: UploadedFile;
    consent: ConsentInput;
    version: number;
    idDocumentType?: IdDocumentType;
    idDocumentTypeOther?: string | null;
  },
  user: AuthUser,
  req?: Request,
) {
  const c = requireCandidate(id);
  if (!args.file) throw fieldError(which, 'A file is required.');
  if (hasOpenVisit(id)) {
    throw ApiError.conflict('CANDIDATE_ON_CAMPUS', null, 'The candidate is on campus. Files cannot be replaced until they check out.');
  }
  const kind: FileKind = which === 'photo' ? 'REGISTERED_PHOTO' : 'REGISTERED_ID_DOCUMENT';
  const idType = which === 'idDocument' ? (args.idDocumentType ?? c.id_document_type) : c.id_document_type;
  const idTypeOther = which === 'idDocument' ? (idType === 'OTHER' ? (args.idDocumentTypeOther ?? c.id_document_type_other) : null) : c.id_document_type_other;
  if (idType === 'OTHER' && !idTypeOther) throw fieldError('idDocumentTypeOther', 'Describe the ID type when "Other" is selected.');
  if (which === 'idDocument') {
    requireMaskedAadhaar(idType, args.consent);
    checkPdf(args.file.buffer);
  } else {
    checkPhotoDimensions(args.file.buffer);
  }
  const column = which === 'photo' ? 'registered_photo_file_id' : 'id_document_file_id';
  const oldId = c[column];
  db.transaction(() => {
    if (c.version !== args.version) throw ApiError.conflict('VERSION_CONFLICT', { currentVersion: c.version });
    insertConsent(id, args.consent, which === 'photo' ? 'PHOTO' : 'ID_DOCUMENT', user, idType, req);
    const f = storage.save({ kind, data: args.file!.buffer, uploadedBy: user.id, candidateId: id, req });
    const now = clock.nowIso();
    const res = db.run(
      `UPDATE candidates SET ${column} = ?, id_document_type = ?, id_document_type_other = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND version = ?`,
      [f.id, idType, idTypeOther, now, id, args.version],
    );
    if (res.changes !== 1) throw ApiError.conflict('VERSION_CONFLICT');
    storage.attach(f.id, { candidateId: id });
    if (oldId) storage.supersede(oldId);
    // New files after a purge: the candidate is bookable again once both are present.
    const after = db.get<CandidateDbRow>('SELECT * FROM candidates WHERE id = ?', [id])!;
    const live = db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM stored_files WHERE purged_at IS NULL AND id IN (?, ?)`,
      [after.registered_photo_file_id, after.id_document_file_id],
    );
    if ((live?.n ?? 0) === 2 && after.files_purged_at) db.run('UPDATE candidates SET files_purged_at = NULL WHERE id = ?', [id]);
    audit.log(
      {
        actorId: user.id,
        action: which === 'photo' ? 'CANDIDATE_PHOTO_REPLACED' : 'CANDIDATE_ID_DOCUMENT_REPLACED',
        entityType: 'Candidate',
        entityId: id,
        candidateId: id,
        details: { idDocumentType: idType, newFileId: f.id, oldFileId: oldId },
      },
      req,
    );
    // The old bytes are deleted only after the new file and the transaction have committed (spec 03 §6.2).
    if (oldId) {
      db.afterCommit(() => {
        storage.delete(oldId, 'SUPERSEDED');
      });
    }
  });
  return candidateDetail(id);
}

// ───────── signed file links ─────────

export function fileUrl(id: string, which: 'photo' | 'id-document', user: AuthUser, req?: Request) {
  const c = requireCandidate(id);
  const fileId = which === 'photo' ? c.registered_photo_file_id : c.id_document_file_id;
  const f = fileId ? storage.get(fileId) : undefined;
  if (!f || f.purged_at) {
    throw ApiError.notFound('FILE_NOT_PRESENT', { purgedAt: f?.purged_at ?? c.files_purged_at }, 'The file is missing or was deleted under the retention policy.');
  }
  const link = storage.issueSignedUrl(f.id, user, { req });
  audit.log(
    { actorId: user.id, action: 'CANDIDATE_FILE_ACCESSED', entityType: 'Candidate', entityId: id, candidateId: id, details: { fileKind: f.kind } },
    req,
  );
  return { url: link.url, expiresAt: link.expiresAt, contentType: link.contentType };
}

// ───────── withdraw consent (OQ-19, DPDP right to erasure) ─────────

export function withdrawConsent(id: string, args: { reason: string }, user: AuthUser, req?: Request) {
  const c = requireCandidate(id);
  if (hasOpenVisit(id)) {
    throw ApiError.conflict('CANDIDATE_ON_CAMPUS', null, 'The candidate is on campus. Check them out before withdrawing consent.');
  }
  const fileIds = db
    .all<{ id: string }>(`SELECT id FROM stored_files WHERE candidate_id = ? AND kind IN ('REGISTERED_PHOTO','REGISTERED_ID_DOCUMENT') AND purged_at IS NULL`, [id])
    .map((r) => r.id);
  db.transaction(() => {
    const now = clock.nowIso();
    const n = db.run('UPDATE consents SET withdrawn_at = ?, withdrawn_recorded_by = ? WHERE candidate_id = ? AND withdrawn_at IS NULL', [now, user.id, id]).changes;
    if (n === 0 && fileIds.length === 0) throw ApiError.conflict('CONSENT_ALREADY_WITHDRAWN', null, 'Consent was already withdrawn.');
    // Future rounds cannot go ahead without the gate photo/ID: cancel them (events tell M6 to email).
    const future = db.all<{ id: string }>(
      `SELECT r.id FROM interview_rounds r JOIN slots s ON s.id = r.slot_id WHERE r.candidate_id = ? AND r.status = 'SCHEDULED' ORDER BY s.start_at`,
      [id],
    );
    for (const r of future) cancelRound(r.id, `Consent withdrawn: ${args.reason}`.slice(0, 500), user.id, { req });
    db.run('UPDATE candidates SET updated_at = ?, version = version + 1 WHERE id = ?', [now, id]);
    audit.log(
      {
        actorId: user.id,
        action: 'CONSENT_WITHDRAWN',
        entityType: 'Candidate',
        entityId: id,
        candidateId: id,
        summary: `Consent withdrawn: ${c.full_name}`,
        details: { filesDeleted: fileIds.length, roundsCancelled: future.length },
      },
      req,
    );
  });
  // Delete the bytes after commit (storage.delete marks rows purged and sets files_purged_at).
  for (const fid of fileIds) storage.delete(fid, 'CONSENT_WITHDRAWN');
  return candidateDetail(id);
}

// ───────── list ─────────

export interface ListQuery {
  q?: string;
  status?: string[];
  position?: string;
  roundDateFrom?: string;
  roundDateTo?: string;
  page: number;
  pageSize: number;
  sort: 'nextRound' | 'name' | 'createdAt';
}

interface ListRow {
  id: string;
  full_name: string;
  email_enc: string;
  phone_enc: string;
  position: string;
  state: string;
  next_round_id: string | null;
  next_start: string | null;
  rounds_completed: number;
  rounds_active: number;
  has_gate_rejection: number;
  created_at: string;
}

export function listCandidates(q: ListQuery) {
  const where: string[] = [];
  const params: Record<string, string | number> = {};
  if (q.q) {
    const term = q.q.trim();
    const ors = ['c.full_name LIKE :like ESCAPE \'\\\'', 'c.email_hash = :emailHash', 'c.position LIKE :like ESCAPE \'\\\''];
    params.like = `%${term.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    params.emailHash = blindIndex(term);
    const phone = normalisePhone(term);
    if (phone) (ors.push('c.phone_hash = :phoneHash'), (params.phoneHash = blindIndex(phone)));
    if (/^\d{4}$/.test(term)) (ors.push('c.phone_last4 = :last4'), (params.last4 = term));
    where.push(`(${ors.join(' OR ')})`);
  }
  if (q.status?.length) {
    const keys = q.status.map((s, i) => {
      params[`st${i}`] = s;
      return `:st${i}`;
    });
    where.push(`c.state IN (${keys.join(', ')})`);
  }
  if (q.position) {
    params.pos = `%${q.position.trim().replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    where.push("c.position LIKE :pos ESCAPE '\\'");
  }
  const tz = getSettings().campusTimezone;
  if (q.roundDateFrom) (params.rFrom = campusDayRange(q.roundDateFrom, tz).start.toISOString()), where.push('nr.start_at >= :rFrom');
  if (q.roundDateTo) (params.rTo = campusDayRange(q.roundDateTo, tz).end.toISOString()), where.push('nr.start_at < :rTo');

  const base = `
    FROM candidates c
    LEFT JOIN (
      SELECT r.candidate_id, r.id AS round_id, s.start_at,
             ROW_NUMBER() OVER (PARTITION BY r.candidate_id ORDER BY s.start_at) AS rn
        FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
       WHERE r.status = 'SCHEDULED'
    ) nr ON nr.candidate_id = c.id AND nr.rn = 1
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  const total = db.get<{ n: number }>(`SELECT COUNT(*) AS n ${base}`, params)?.n ?? 0;
  const order =
    q.sort === 'name'
      ? 'c.full_name COLLATE NOCASE ASC, c.id'
      : q.sort === 'createdAt'
        ? 'c.created_at DESC, c.id'
        : 'nr.start_at IS NULL, nr.start_at ASC, c.created_at DESC, c.id';
  const rows = db.all<ListRow>(
    `SELECT c.id, c.full_name, c.email_enc, c.phone_enc, c.position, c.state, c.created_at,
            nr.round_id AS next_round_id, nr.start_at AS next_start,
            (SELECT COUNT(*) FROM interview_rounds x WHERE x.candidate_id = c.id AND x.status IN ('COMPLETED','NO_SHOW')) AS rounds_completed,
            (SELECT COUNT(*) FROM interview_rounds x WHERE x.candidate_id = c.id AND x.status = 'SCHEDULED') AS rounds_active,
            EXISTS (SELECT 1 FROM verifications v WHERE v.candidate_id = c.id AND v.decision = 'REJECTED') AS has_gate_rejection
     ${base} ORDER BY ${order} LIMIT :limit OFFSET :offset`,
    { ...params, limit: q.pageSize, offset: (q.page - 1) * q.pageSize },
  );
  const items = rows.map((r) => {
    let nextRound: { id: string; roundNumber: number; start: string; interviewerName: string } | null = null;
    if (r.next_round_id) {
      const nr = db.get<{ round_number: number; start_at: string; name: string }>(
        `SELECT r.round_number, s.start_at, u.name FROM interview_rounds r JOIN slots s ON s.id = r.slot_id JOIN users u ON u.id = s.interviewer_id WHERE r.id = ?`,
        [r.next_round_id],
      );
      if (nr) nextRound = { id: r.next_round_id, roundNumber: nr.round_number, start: nr.start_at, interviewerName: nr.name };
    }
    return {
      id: r.id,
      name: r.full_name,
      email: decryptFieldSafe(r.email_enc),
      phone: decryptFieldSafe(r.phone_enc),
      position: r.position,
      status: r.state,
      nextRound,
      roundsCompleted: r.rounds_completed,
      roundsActive: r.rounds_active,
      hasGateRejection: !!r.has_gate_rejection,
      createdAt: r.created_at,
    };
  });
  return { items, page: q.page, pageSize: q.pageSize, total };
}

function decryptFieldSafe(v: string): string {
  try {
    return decryptField(v);
  } catch {
    return '';
  }
}
