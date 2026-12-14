// M3 shared helpers: row types, input normalisation and response builders (spec 03 §4).
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import {
  ApiError,
  CONSENT_METHODS,
  ID_DOCUMENT_TYPES,
  db,
  decryptField,
  getConsentText,
  getCandidateStateView,
  z,
  type CandidateState,
  type ConsentMethod,
  type IdDocumentType,
  type Role,
  type RoundCancelCode,
  type RoundResult,
  type RoundStatus,
  type SlotRef,
  type CandidateRef,
} from '../../core';

// ───────── rows ─────────

export interface CandidateDbRow {
  id: string;
  full_name: string;
  email_enc: string;
  email_hash: string;
  phone_enc: string;
  phone_hash: string;
  phone_last4: string | null;
  position: string;
  id_document_type: IdDocumentType;
  id_document_type_other: string | null;
  registered_photo_file_id: string | null;
  id_document_file_id: string | null;
  current_consent_id: string | null;
  state: CandidateState;
  interview_completed_at: string | null;
  completion_reason: string | null;
  files_purged_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  version: number;
}

export interface RoundJoinRow {
  id: string;
  candidate_id: string;
  slot_id: string;
  round_number: number;
  status: RoundStatus;
  result: RoundResult | null;
  completed_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  cancel_reason_code: RoundCancelCode | null;
  booked_at: string;
  booked_by: string;
  reschedule_count: number;
  version: number;
  start_at: string;
  end_at: string;
  slot_status: string;
  interviewer_id: string;
  interviewer_name: string;
  interviewer_email: string;
}

export const ROUND_JOIN_SQL = `
  SELECT r.id, r.candidate_id, r.slot_id, r.round_number, r.status, r.result, r.completed_at, r.cancelled_at,
         r.cancel_reason, r.cancel_reason_code, r.booked_at, r.booked_by, r.reschedule_count, r.version,
         s.start_at, s.end_at, s.status AS slot_status, s.interviewer_id,
         u.name AS interviewer_name, u.email AS interviewer_email
    FROM interview_rounds r
    JOIN slots s ON s.id = r.slot_id
    JOIN users u ON u.id = s.interviewer_id`;

export function getCandidateRow(id: string): CandidateDbRow | undefined {
  return db.get<CandidateDbRow>('SELECT * FROM candidates WHERE id = ?', [id]);
}

export function requireCandidate(id: string): CandidateDbRow {
  const row = getCandidateRow(id);
  if (!row) throw ApiError.notFound('CANDIDATE_NOT_FOUND', null, 'Candidate not found.');
  return row;
}

export function getRoundJoin(roundId: string): RoundJoinRow | undefined {
  return db.get<RoundJoinRow>(`${ROUND_JOIN_SQL} WHERE r.id = ?`, [roundId]);
}

// ───────── normalisation & validation ─────────

/** E.164 with +91 as the default country (spec 03 A3). Returns null when invalid. */
export function normalisePhone(input: string): string | null {
  const p = parsePhoneNumberFromString(String(input).trim(), 'IN');
  if (!p || !p.isValid()) return null;
  return p.number;
}

export const IdTypeSchema = z.enum(ID_DOCUMENT_TYPES);

export const ProfileSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  phone: z.string().trim().min(5).max(30),
  position: z.string().trim().min(1).max(100),
  idDocumentType: IdTypeSchema,
  idDocumentTypeOther: z.string().trim().max(50).optional().nullable(),
});

export function fieldError(path: string, message: string, status = 400): ApiError {
  return new ApiError(status, 'VALIDATION_ERROR', { fields: [{ path, message, code: 'custom' }] });
}

/** Check the cross-field rules: OTHER needs a description; phone must normalise. */
export function finishProfile<T extends { phone?: string; idDocumentType?: IdDocumentType; idDocumentTypeOther?: string | null }>(p: T): T {
  if (p.phone !== undefined) {
    const n = normalisePhone(p.phone);
    if (!n) throw fieldError('phone', 'Enter a valid phone number (default country +91).');
    p.phone = n;
  }
  if (p.idDocumentType !== undefined) {
    if (p.idDocumentType === 'OTHER') {
      if (!p.idDocumentTypeOther) throw fieldError('idDocumentTypeOther', 'Describe the ID type when "Other" is selected.');
    } else {
      p.idDocumentTypeOther = null;
    }
  }
  return p;
}

export const ConsentSchema = z.object({
  accepted: z.literal(true),
  consentTextVersion: z.string().min(1).max(40),
  method: z.enum(CONSENT_METHODS),
  note: z.string().trim().max(500).optional().nullable(),
  /** OQ-8: only masked Aadhaar is accepted — HR confirms the first 8 digits are masked. */
  aadhaarMasked: z.boolean().optional(),
});
export type ConsentInput = z.infer<typeof ConsentSchema>;

/**
 * Parse the multipart `consent` field (JSON string or object). Rule C1:
 * missing / not accepted → 422 CONSENT_REQUIRED; old version → 422 CONSENT_VERSION_STALE.
 */
export function parseConsent(raw: unknown): ConsentInput & { method: ConsentMethod } {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
  }
  if (!value || typeof value !== 'object' || (value as { accepted?: unknown }).accepted !== true) {
    throw ApiError.unprocessable('CONSENT_REQUIRED', null, 'The candidate’s consent must be recorded before a photo or ID is uploaded.');
  }
  const parsed = ConsentSchema.safeParse(value);
  if (!parsed.success) {
    throw ApiError.unprocessable('CONSENT_REQUIRED', { fields: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
  }
  const current = getConsentText().version;
  if (parsed.data.consentTextVersion !== current) {
    throw ApiError.unprocessable('CONSENT_VERSION_STALE', { currentVersion: current }, 'The consent text has changed. Reload it and ask again.');
  }
  return parsed.data;
}

export function requireMaskedAadhaar(idType: IdDocumentType, consent: ConsentInput): void {
  if (idType === 'AADHAAR' && consent.aadhaarMasked !== true) {
    throw ApiError.unprocessable('AADHAAR_MASK_REQUIRED', null, 'Only a masked Aadhaar (first 8 digits hidden) may be uploaded. Confirm it is masked.');
  }
}

/** Parse a version from the body or an If-Match header ("3" or W/"3"). */
export function readVersion(bodyVersion: unknown, ifMatch: string | undefined): number {
  const raw = bodyVersion ?? (ifMatch ? ifMatch.replace(/^W\//, '').replace(/"/g, '') : undefined);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw fieldError('version', 'version is required (optimistic locking).');
  return n;
}

// ───────── response builders ─────────

export interface RoundView {
  id: string;
  candidateId: string;
  roundNumber: number;
  status: RoundStatus;
  result: RoundResult | null;
  slot: { id: string; start: string; end: string; status: string };
  interviewer: { id: string; name: string };
  bookedAt: string;
  rescheduleCount: number;
  completedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  cancelReasonCode: RoundCancelCode | null;
  version: number;
}

export function roundView(r: RoundJoinRow): RoundView {
  return {
    id: r.id,
    candidateId: r.candidate_id,
    roundNumber: r.round_number,
    status: r.status,
    result: r.result,
    slot: { id: r.slot_id, start: r.start_at, end: r.end_at, status: r.slot_status },
    interviewer: { id: r.interviewer_id, name: r.interviewer_name },
    bookedAt: r.booked_at,
    rescheduleCount: r.reschedule_count,
    completedAt: r.completed_at,
    cancelledAt: r.cancelled_at,
    cancelReason: r.cancel_reason,
    cancelReasonCode: r.cancel_reason_code,
    version: r.version,
  };
}

export function roundViewById(roundId: string): RoundView {
  const r = getRoundJoin(roundId);
  if (!r) throw ApiError.notFound('ROUND_NOT_FOUND');
  return roundView(r);
}

function fileInfo(fileId: string | null) {
  if (!fileId) return { present: false, purgedAt: null as string | null, contentType: null as string | null };
  const f = db.get<{ purged_at: string | null; content_type: string }>('SELECT purged_at, content_type FROM stored_files WHERE id = ?', [fileId]);
  if (!f) return { present: false, purgedAt: null, contentType: null };
  return { present: !f.purged_at, purgedAt: f.purged_at, contentType: f.content_type };
}

/** True when both registered files exist and are not purged (booking rule B6). */
export function hasLiveFiles(c: CandidateDbRow): boolean {
  return fileInfo(c.registered_photo_file_id).present && fileInfo(c.id_document_file_id).present;
}

export function candidateDetail(id: string) {
  const c = requireCandidate(id);
  const view = getCandidateStateView(id);
  const consents = db.all<{
    id: string;
    consent_text_version: string;
    scope: string;
    method: string;
    note: string | null;
    captured_at: string;
    captured_by_name: string | null;
    withdrawn_at: string | null;
  }>(
    `SELECT k.id, k.consent_text_version, k.scope, k.method, k.note, k.captured_at, u.name AS captured_by_name, k.withdrawn_at
       FROM consents k LEFT JOIN users u ON u.id = k.captured_by
      WHERE k.candidate_id = ? ORDER BY k.captured_at DESC, k.rowid DESC`,
    [id],
  );
  const rounds = db.all<RoundJoinRow>(`${ROUND_JOIN_SQL} WHERE r.candidate_id = ? ORDER BY s.start_at, r.round_number`, [id]);
  const verifications = db.all<{ id: string; decision: string; reason_code: string | null; reason: string | null; decided_at: string; guard_name: string | null }>(
    `SELECT v.id, v.decision, v.reason_code, v.reason, v.decided_at, u.name AS guard_name
       FROM verifications v LEFT JOIN users u ON u.id = v.guard_id WHERE v.candidate_id = ? ORDER BY v.decided_at DESC`,
    [id],
  );
  const visits = db.all<{ id: string; checked_in_at: string; checked_out_at: string | null; checkout_type: string | null }>(
    'SELECT id, checked_in_at, checked_out_at, checkout_type FROM campus_visits WHERE candidate_id = ? ORDER BY checked_in_at DESC',
    [id],
  );
  return {
    id: c.id,
    name: c.full_name,
    email: decryptField(c.email_enc),
    phone: decryptField(c.phone_enc),
    position: c.position,
    idDocumentType: c.id_document_type,
    idDocumentTypeOther: c.id_document_type_other,
    status: c.state,
    stateView: {
      state: view.state,
      interviewCompletedAt: view.interviewCompletedAt,
      completionReason: view.completionReason,
      onCampus: view.onCampus,
      checkedInAt: view.checkedInAt,
      minutesSinceCompletion: view.minutesSinceCompletion,
      overstay: view.overstay,
      roundsTotal: view.roundsTotal,
      roundsDone: view.roundsDone,
    },
    files: { photo: fileInfo(c.registered_photo_file_id), idDocument: fileInfo(c.id_document_file_id) },
    filesPurgedAt: c.files_purged_at,
    consentWithdrawn: consents.length > 0 && consents.every((k) => !!k.withdrawn_at),
    consents: consents.map((k) => ({
      id: k.id,
      version: k.consent_text_version,
      scope: k.scope,
      method: k.method,
      note: k.note,
      recordedBy: k.captured_by_name,
      recordedAt: k.captured_at,
      withdrawnAt: k.withdrawn_at,
    })),
    rounds: rounds.map(roundView),
    verifications: verifications.map((v) => ({
      id: v.id,
      decision: v.decision,
      reasonCode: v.reason_code,
      reason: v.reason,
      decidedAt: v.decided_at,
      guardName: v.guard_name,
    })),
    campusVisit: visits[0]
      ? { id: visits[0].id, checkedInAt: visits[0].checked_in_at, checkedOutAt: visits[0].checked_out_at, checkoutType: visits[0].checkout_type }
      : null,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    version: c.version,
  };
}

export type CandidateDetail = ReturnType<typeof candidateDetail>;

// ───────── event refs ─────────

export function slotRef(r: Pick<RoundJoinRow, 'slot_id' | 'interviewer_id' | 'interviewer_name' | 'interviewer_email' | 'start_at' | 'end_at'>): SlotRef {
  return {
    slot_id: r.slot_id,
    interviewer_user_id: r.interviewer_id,
    interviewer_name: r.interviewer_name,
    interviewer_email: r.interviewer_email,
    start_at: r.start_at,
    end_at: r.end_at,
  };
}

/** Candidate snapshot for events. Contains the decrypted email (M6 needs it): never log it. */
export function candidateRef(c: CandidateDbRow): CandidateRef & { phone: string } {
  return { candidate_id: c.id, name: c.full_name, email: decryptField(c.email_enc), position: c.position, phone: decryptField(c.phone_enc) };
}

export function actorRef(userId: string): { id: string; name: string; role: Role } | undefined {
  return db.get<{ id: string; name: string; role: Role }>('SELECT id, name, role FROM users WHERE id = ?', [userId]);
}
