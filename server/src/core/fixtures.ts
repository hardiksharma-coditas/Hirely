// Data builders for TESTS and the SEED script. They insert rows directly (bypassing module business
// rules such as "slot must be in the future") but keep the invariants: slot status flips, files are
// encrypted via storage, and recomputeCandidateState() runs after every round/verification/visit change.
// Module endpoints must NOT use these — implement the real rules in your module.

import { randomUUID } from 'node:crypto';
import type { CheckoutType, IdDocumentType, RejectionReasonCode, Role, RoundResult } from '../../../shared/enums';
import { recomputeCandidateState } from './candidateState';
import { clock } from './clock';
import { getConsentText } from './consentText';
import { blindIndex, encryptField } from './crypto';
import { db } from './db';
import { placeholderAvatarPng, placeholderIdCardPng } from './images';
import { storage } from './storage';

export interface UserRow {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: number;
  password_hash: string | null;
  must_change_password: number;
  failed_login_count: number;
  locked_until: string | null;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

let seq = 0;
const nextSeq = () => ++seq;

export function createUser(opts: {
  role: Role;
  name?: string;
  email?: string;
  passwordHash?: string | null;
  active?: boolean;
  mustChangePassword?: boolean;
  id?: string;
}): UserRow {
  const id = opts.id ?? randomUUID();
  const n = nextSeq();
  const now = clock.nowIso();
  db.run(
    `INSERT INTO users (id, name, email, role, active, password_hash, must_change_password, password_changed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      opts.name ?? `${opts.role[0]}${opts.role.slice(1).toLowerCase()} User ${n}`,
      (opts.email ?? `${opts.role.toLowerCase()}${n}-${id.slice(0, 6)}@example.test`).toLowerCase().trim(),
      opts.role,
      opts.active === false ? 0 : 1,
      opts.passwordHash ?? null,
      opts.mustChangePassword ? 1 : 0,
      now,
      now,
      now,
    ],
  );
  return db.get<UserRow>('SELECT * FROM users WHERE id = ?', [id])!;
}

export interface SlotRow {
  id: string;
  interviewer_id: string;
  start_at: string;
  end_at: string;
  status: 'FREE' | 'BOOKED' | 'CANCELLED';
  notes: string | null;
  version: number;
}

export function createSlot(opts: {
  interviewerId: string;
  startAt: string | Date;
  endAt?: string | Date;
  durationMinutes?: number;
  createdBy?: string;
  notes?: string | null;
}): SlotRow {
  const id = randomUUID();
  const start = new Date(opts.startAt);
  const end = opts.endAt ? new Date(opts.endAt) : new Date(start.getTime() + (opts.durationMinutes ?? 45) * 60_000);
  const now = clock.nowIso();
  db.run(
    `INSERT INTO slots (id, interviewer_id, start_at, end_at, status, notes, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'FREE', ?, ?, ?, ?)`,
    [id, opts.interviewerId, start.toISOString(), end.toISOString(), opts.notes ?? null, opts.createdBy ?? opts.interviewerId, now, now],
  );
  return db.get<SlotRow>('SELECT * FROM slots WHERE id = ?', [id])!;
}

export function cancelSlot(slotId: string, by: string, reason = 'Cancelled'): void {
  db.run(`UPDATE slots SET status = 'CANCELLED', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, version = version + 1, updated_at = ? WHERE id = ?`, [
    clock.nowIso(),
    by,
    reason,
    clock.nowIso(),
    slotId,
  ]);
}

export interface CandidateRow {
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
  state: string;
  interview_completed_at: string | null;
  completion_reason: string | null;
  files_purged_at: string | null;
  created_by: string;
  created_at: string;
  version: number;
}

/** Create a candidate with consent and (by default) placeholder registered photo + ID files. */
export function createCandidate(opts: {
  createdBy: string;
  name?: string;
  email?: string;
  phone?: string;
  position?: string;
  idDocumentType?: IdDocumentType;
  withFiles?: boolean;
  createdAt?: string;
}): CandidateRow {
  return db.transaction(() => {
    const id = randomUUID();
    const n = nextSeq();
    const name = opts.name ?? `Candidate ${n}`;
    const email = (opts.email ?? `candidate${n}-${id.slice(0, 6)}@example.test`).toLowerCase();
    const phone = opts.phone ?? `+9198${String(76543210 + n).padStart(8, '0')}`;
    const now = opts.createdAt ?? clock.nowIso();
    db.run(
      `INSERT INTO candidates (id, full_name, email_enc, email_hash, phone_enc, phone_hash, phone_last4, position,
         id_document_type, state, state_computed_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNSCHEDULED', ?, ?, ?, ?)`,
      [id, name, encryptField(email), blindIndex(email), encryptField(phone), blindIndex(phone), phone.replace(/\D/g, '').slice(-4),
        opts.position ?? 'Software Engineer', opts.idDocumentType ?? 'PASSPORT', now, opts.createdBy, now, now],
    );
    const consentId = randomUUID();
    const text = getConsentText();
    db.run(
      `INSERT INTO consents (id, candidate_id, consent_text_version, consent_text_sha256, scope, method, captured_by, captured_at, created_at)
       VALUES (?, ?, ?, ?, 'PHOTO_AND_ID', 'WRITTEN', ?, ?, ?)`,
      [consentId, id, text.version, text.sha256, opts.createdBy, now, now],
    );
    db.run('UPDATE candidates SET current_consent_id = ? WHERE id = ?', [consentId, id]);
    if (opts.withFiles !== false) {
      const photo = storage.save({ kind: 'REGISTERED_PHOTO', data: placeholderAvatarPng(name), uploadedBy: opts.createdBy });
      const doc = storage.save({ kind: 'REGISTERED_ID_DOCUMENT', data: placeholderIdCardPng(name), uploadedBy: opts.createdBy });
      db.run('UPDATE candidates SET registered_photo_file_id = ?, id_document_file_id = ? WHERE id = ?', [photo.id, doc.id, id]);
      storage.attach(photo.id, { candidateId: id });
      storage.attach(doc.id, { candidateId: id });
    }
    return db.get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', [id])!;
  });
}

export interface RoundRow {
  id: string;
  candidate_id: string;
  slot_id: string;
  round_number: number;
  status: 'SCHEDULED' | 'COMPLETED' | 'NO_SHOW' | 'CANCELLED';
  result: RoundResult | null;
  completed_at: string | null;
  version: number;
}

/** Book a round into a slot (slot → BOOKED) and recompute state. */
export function bookRound(opts: { candidateId: string; slotId: string; bookedBy: string; roundNumber?: number }): RoundRow {
  return db.transaction(() => {
    const id = randomUUID();
    const now = clock.nowIso();
    const num =
      opts.roundNumber ??
      (db.get<{ n: number | null }>(`SELECT MAX(round_number) AS n FROM interview_rounds WHERE candidate_id = ? AND status <> 'CANCELLED'`, [opts.candidateId])?.n ?? 0) + 1;
    db.run(`UPDATE slots SET status = 'BOOKED', version = version + 1, updated_at = ? WHERE id = ?`, [now, opts.slotId]);
    db.run(
      `INSERT INTO interview_rounds (id, candidate_id, slot_id, round_number, status, booked_by, booked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'SCHEDULED', ?, ?, ?, ?)`,
      [id, opts.candidateId, opts.slotId, num, opts.bookedBy, now, now, now],
    );
    storage.recomputePurgeAfter(opts.candidateId);
    recomputeCandidateState(opts.candidateId, { actorId: opts.bookedBy });
    return db.get<RoundRow>('SELECT * FROM interview_rounds WHERE id = ?', [id])!;
  });
}

/** Record an outcome (COMPLETED with optional result, or NO_SHOW) and recompute state. */
export function completeRound(opts: { roundId: string; by: string; result?: RoundResult | null; status?: 'COMPLETED' | 'NO_SHOW'; at?: string }): RoundRow {
  return db.transaction(() => {
    const status = opts.status ?? 'COMPLETED';
    const at = opts.at ?? clock.nowIso();
    db.run(
      `UPDATE interview_rounds SET status = ?, result = ?, completed_at = ?, completed_by = ?, version = version + 1, updated_at = ? WHERE id = ?`,
      [status, status === 'COMPLETED' ? (opts.result ?? null) : null, at, opts.by, at, opts.roundId],
    );
    const r = db.get<RoundRow>('SELECT * FROM interview_rounds WHERE id = ?', [opts.roundId])!;
    recomputeCandidateState(r.candidate_id, { actorId: opts.by });
    return r;
  });
}

/** Cancel a round; frees its slot unless freeSlot=false. */
export function cancelRound(opts: { roundId: string; by: string; reason?: string; code?: 'HR_CANCELLED' | 'SLOT_CASCADE' | 'AUTO_AFTER_FAIL'; freeSlot?: boolean }): RoundRow {
  return db.transaction(() => {
    const now = clock.nowIso();
    const r = db.get<RoundRow>('SELECT * FROM interview_rounds WHERE id = ?', [opts.roundId])!;
    db.run(
      `UPDATE interview_rounds SET status = 'CANCELLED', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, cancel_reason_code = ?, version = version + 1, updated_at = ? WHERE id = ?`,
      [now, opts.by, opts.reason ?? 'Cancelled', opts.code ?? 'HR_CANCELLED', now, opts.roundId],
    );
    if (opts.freeSlot !== false) db.run(`UPDATE slots SET status = 'FREE', version = version + 1, updated_at = ? WHERE id = ? AND status = 'BOOKED'`, [now, r.slot_id]);
    storage.recomputePurgeAfter(r.candidate_id);
    recomputeCandidateState(r.candidate_id, { actorId: opts.by });
    return db.get<RoundRow>('SELECT * FROM interview_rounds WHERE id = ?', [opts.roundId])!;
  });
}

/** Record a gate verification (with placeholder gate photos). APPROVED also opens a campus visit (check-in). */
export function recordVerification(opts: {
  candidateId: string;
  guardId: string;
  decision: 'APPROVED' | 'REJECTED';
  reasonCode?: RejectionReasonCode;
  reason?: string | null;
  at?: string;
  withFiles?: boolean;
}): { verificationId: string; visitId: string | null } {
  return db.transaction(() => {
    const id = randomUUID();
    const at = opts.at ?? clock.nowIso();
    let liveId: string | null = null;
    let idPhotoId: string | null = null;
    if (opts.withFiles !== false) {
      liveId = storage.save({ kind: 'GATE_LIVE_PHOTO', data: placeholderAvatarPng(id), uploadedBy: opts.guardId }).id;
      idPhotoId = storage.save({ kind: 'GATE_ID_PHOTO', data: placeholderIdCardPng(id), uploadedBy: opts.guardId }).id;
    }
    db.run(
      `INSERT INTO verifications (id, candidate_id, guard_id, live_photo_file_id, gate_id_file_id, decision, reason_code, reason, decided_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, opts.candidateId, opts.guardId, liveId, idPhotoId, opts.decision, opts.decision === 'REJECTED' ? (opts.reasonCode ?? 'FACE_MISMATCH') : null, opts.reason ?? null, at, at],
    );
    if (liveId) storage.attach(liveId, { candidateId: opts.candidateId, verificationId: id });
    if (idPhotoId) storage.attach(idPhotoId, { candidateId: opts.candidateId, verificationId: id });
    let visitId: string | null = null;
    if (opts.decision === 'APPROVED') {
      visitId = randomUUID();
      db.run(
        `INSERT INTO campus_visits (id, candidate_id, verification_id, checked_in_at, checked_in_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [visitId, opts.candidateId, id, at, opts.guardId, at, at],
      );
      db.run('UPDATE verifications SET campus_visit_id = ? WHERE id = ?', [visitId, id]);
    }
    recomputeCandidateState(opts.candidateId, { actorId: opts.guardId });
    return { verificationId: id, visitId };
  });
}

export function checkOutVisit(opts: { visitId: string; by: string; at?: string; type?: CheckoutType; note?: string | null }): void {
  db.transaction(() => {
    const at = opts.at ?? clock.nowIso();
    db.run(`UPDATE campus_visits SET checked_out_at = ?, checked_out_by = ?, checkout_type = ?, checkout_note = ?, updated_at = ? WHERE id = ?`, [
      at,
      opts.by,
      opts.type ?? 'NORMAL',
      opts.note ?? null,
      at,
      opts.visitId,
    ]);
    const v = db.get<{ candidate_id: string }>('SELECT candidate_id FROM campus_visits WHERE id = ?', [opts.visitId])!;
    recomputeCandidateState(v.candidate_id, { actorId: opts.by });
  });
}

export const fixtures = {
  createUser,
  createSlot,
  cancelSlot,
  createCandidate,
  bookRound,
  completeRound,
  cancelRound,
  recordVerification,
  checkOutVisit,
};
