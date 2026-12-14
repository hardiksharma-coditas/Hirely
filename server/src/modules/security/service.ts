// M5 — Security desk: business logic (spec 05). Routes live in index.ts.
//
// "Today" = the campus-local calendar date (Settings.campus_timezone). A candidate is "in scope" for
// the desk when they have a non-cancelled round whose slot starts today, or an open campus visit.

import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import {
  ApiError,
  audit,
  blindIndex,
  campusDayRange,
  clock,
  computeStateFor,
  db,
  decryptField,
  events,
  getSettings,
  isConstraintError,
  recomputeCandidateState,
  storage,
  type AuthUser,
  type CandidateState,
  type CheckoutType,
  type IdDocumentType,
  type RejectionReasonCode,
  type RoundStatus,
  type VerificationDecision,
} from '../../core';

// ───────── types ─────────

export interface RoundToday {
  roundId: string;
  roundNumber: number;
  start: string;
  end: string;
  interviewerId: string;
  interviewerName: string;
  status: RoundStatus;
}

export interface FileRef {
  url: string | null;
  purged: boolean;
  purgedAt: string | null;
  missing: boolean;
  mimeType: string | null;
}

export type Blocker =
  | 'NOT_SCHEDULED_TODAY'
  | 'ALREADY_CHECKED_IN'
  | 'REGISTERED_PHOTO_MISSING'
  | 'REGISTERED_ID_MISSING'
  | 'INTERVIEW_ALREADY_COMPLETE';

export interface Eligibility {
  canApprove: boolean;
  canReject: boolean;
  blockers: Blocker[];
  warnings: Array<'PRIOR_REJECTION_TODAY'>;
}

interface CandidateBase {
  id: string;
  full_name: string;
  position: string;
  email_enc: string;
  email_hash: string;
  phone_last4: string | null;
  id_document_type: IdDocumentType;
  id_document_type_other: string | null;
  registered_photo_file_id: string | null;
  id_document_file_id: string | null;
  created_by: string;
}

interface VerificationRow {
  id: string;
  candidate_id: string;
  guard_id: string;
  guard_name?: string;
  decision: VerificationDecision;
  reason_code: RejectionReasonCode | null;
  reason: string | null;
  prior_rejection_acknowledged: number;
  campus_visit_id: string | null;
  idempotency_key: string | null;
  decided_at: string;
  live_photo_file_id: string | null;
  gate_id_file_id: string | null;
}

interface VisitRow {
  id: string;
  candidate_id: string;
  verification_id: string;
  checked_in_at: string;
  checked_in_by: string;
  checked_out_at: string | null;
  checked_out_by: string | null;
  checkout_type: CheckoutType | null;
  checkout_note: string | null;
  overstay_alert_sent_at: string | null;
}

// ───────── helpers ─────────

function todayRange(now = clock.now()): { start: string; end: string } {
  const { start, end } = campusDayRange(now, getSettings().campusTimezone);
  return { start: start.toISOString(), end: end.toISOString() };
}

export function maskPhone(last4: string | null): string {
  return last4 ? `******${last4}` : '**********';
}

/** Lower-case and strip diacritics (accent-insensitive matching). */
export function foldText(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

function loadCandidate(candidateId: string): CandidateBase | undefined {
  return db.get<CandidateBase>(
    `SELECT id, full_name, position, email_enc, email_hash, phone_last4, id_document_type, id_document_type_other,
            registered_photo_file_id, id_document_file_id, created_by
       FROM candidates WHERE id = ?`,
    [candidateId],
  );
}

/** Non-cancelled rounds whose slot starts today (campus tz), ordered by start. */
function roundsTodayFor(candidateIds: string[], range = todayRange()): Map<string, RoundToday[]> {
  const out = new Map<string, RoundToday[]>();
  if (candidateIds.length === 0) return out;
  const placeholders = candidateIds.map(() => '?').join(',');
  const rows = db.all<RoundToday & { candidateId: string }>(
    `SELECT r.candidate_id AS candidateId, r.id AS roundId, r.round_number AS roundNumber, s.start_at AS start, s.end_at AS "end",
            s.interviewer_id AS interviewerId, u.name AS interviewerName, r.status AS status
       FROM interview_rounds r JOIN slots s ON s.id = r.slot_id JOIN users u ON u.id = s.interviewer_id
      WHERE r.status <> 'CANCELLED' AND s.start_at >= ? AND s.start_at < ? AND r.candidate_id IN (${placeholders})
      ORDER BY s.start_at, r.round_number`,
    [range.start, range.end, ...candidateIds],
  );
  for (const { candidateId, ...r } of rows) {
    const list = out.get(candidateId) ?? [];
    list.push(r);
    out.set(candidateId, list);
  }
  return out;
}

function openVisitFor(candidateId: string): VisitRow | undefined {
  return db.get<VisitRow>('SELECT * FROM campus_visits WHERE candidate_id = ? AND checked_out_at IS NULL', [candidateId]);
}

function verificationsToday(candidateId: string, range = todayRange()): VerificationRow[] {
  return db.all<VerificationRow>(
    `SELECT v.*, u.name AS guard_name FROM verifications v JOIN users u ON u.id = v.guard_id
      WHERE v.candidate_id = ? AND v.decided_at >= ? AND v.decided_at < ?
      ORDER BY v.decided_at DESC, v.rowid DESC`,
    [candidateId, range.start, range.end],
  );
}

/** Signed link for a file, or a placeholder description (missing / purged / not accessible). */
function fileRef(fileId: string | null, user: AuthUser, req?: Request, auditLink = true): FileRef {
  if (!fileId) return { url: null, purged: false, purgedAt: null, missing: true, mimeType: null };
  const f = storage.get(fileId);
  if (!f) return { url: null, purged: false, purgedAt: null, missing: true, mimeType: null };
  if (f.purged_at) return { url: null, purged: true, purgedAt: f.purged_at, missing: false, mimeType: f.content_type };
  try {
    const link = storage.issueSignedUrl(fileId, user, { req, audit: auditLink });
    return { url: link.url, purged: false, purgedAt: null, missing: false, mimeType: link.contentType };
  } catch (err) {
    if (err instanceof ApiError && err.code === 'FILE_PURGED') {
      return { url: null, purged: true, purgedAt: f.purged_at, missing: false, mimeType: f.content_type };
    }
    return { url: null, purged: false, purgedAt: null, missing: true, mimeType: f.content_type };
  }
}

function fileUsable(fileId: string | null): boolean {
  if (!fileId) return false;
  const f = storage.get(fileId);
  return !!f && !f.purged_at;
}

function eligibilityFor(c: CandidateBase, rounds: RoundToday[], openVisit: VisitRow | undefined, verifs: VerificationRow[]): Eligibility {
  const blockers: Blocker[] = [];
  if (rounds.length === 0) blockers.push('NOT_SCHEDULED_TODAY');
  if (openVisit) blockers.push('ALREADY_CHECKED_IN');
  if (!fileUsable(c.registered_photo_file_id)) blockers.push('REGISTERED_PHOTO_MISSING');
  if (!fileUsable(c.id_document_file_id)) blockers.push('REGISTERED_ID_MISSING');
  if (rounds.length > 0 && !rounds.some((r) => r.status === 'SCHEDULED')) blockers.push('INTERVIEW_ALREADY_COMPLETE');
  const warnings: Eligibility['warnings'] = verifs.some((v) => v.decision === 'REJECTED') ? ['PRIOR_REJECTION_TODAY'] : [];
  return {
    canApprove: blockers.length === 0,
    canReject: !openVisit && rounds.length > 0,
    blockers,
    warnings,
  };
}

function inScope(candidateId: string): boolean {
  return (roundsTodayFor([candidateId]).get(candidateId)?.length ?? 0) > 0 || !!openVisitFor(candidateId);
}

const roundOut = (r: RoundToday) => ({
  roundId: r.roundId,
  roundNumber: r.roundNumber,
  start: r.start,
  end: r.end,
  interviewerName: r.interviewerName,
  status: r.status,
});

// ───────── T5.1 search ─────────

export function searchToday(user: AuthUser, q: string | undefined, state: CandidateState | undefined) {
  const range = todayRange();
  const candidates = db.all<CandidateBase & { state: CandidateState }>(
    `SELECT DISTINCT c.id, c.full_name, c.position, c.email_enc, c.email_hash, c.phone_last4, c.id_document_type,
            c.id_document_type_other, c.registered_photo_file_id, c.id_document_file_id, c.created_by, c.state
       FROM candidates c JOIN interview_rounds r ON r.candidate_id = c.id JOIN slots s ON s.id = r.slot_id
      WHERE r.status <> 'CANCELLED' AND s.start_at >= ? AND s.start_at < ?`,
    [range.start, range.end],
  );
  let filtered = candidates;
  if (q) {
    const folded = foldText(q);
    const emailHash = q.includes('@') ? blindIndex(q) : null;
    const digits = q.replace(/\D/g, '');
    filtered = candidates.filter(
      (c) =>
        foldText(c.full_name).includes(folded) ||
        (emailHash !== null && c.email_hash === emailHash) ||
        (/^\d{4}$/.test(q.trim()) && c.phone_last4 === digits) ||
        c.id.toLowerCase() === q.trim().toLowerCase(),
    );
  }
  const ids = filtered.map((c) => c.id);
  const rounds = roundsTodayFor(ids, range);
  const now = clock.now();
  const items = filtered
    .map((c) => {
      const view = computeStateFor(c.id, now);
      const rs = rounds.get(c.id) ?? [];
      const last = db.get<{ decision: VerificationDecision; reason_code: RejectionReasonCode | null; decided_at: string }>(
        `SELECT decision, reason_code, decided_at FROM verifications WHERE candidate_id = ? AND decided_at >= ? AND decided_at < ?
          ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
        [c.id, range.start, range.end],
      );
      const thumb = fileRef(c.registered_photo_file_id, user, undefined, false);
      return {
        candidateId: c.id,
        name: c.full_name,
        position: c.position,
        phoneMasked: maskPhone(c.phone_last4),
        derivedState: view.state,
        rounds: rs.map(roundOut),
        firstRoundStart: rs[0]?.start ?? null,
        openVisitId: view.openVisitId,
        lastVerification: last ? { decision: last.decision, reasonCode: last.reason_code, at: last.decided_at } : null,
        thumbnailUrl: thumb.url,
        thumbnailPurged: thumb.purged,
      };
    })
    .filter((it) => !state || it.derivedState === state)
    .sort((a, b) => (a.firstRoundStart ?? '').localeCompare(b.firstRoundStart ?? '') || a.name.localeCompare(b.name));
  return { serverTime: now.toISOString(), items };
}

// ───────── T5.2 verify context ─────────

export function verifyContext(user: AuthUser, candidateId: string, req?: Request) {
  const c = loadCandidate(candidateId);
  if (!c || !inScope(candidateId)) throw ApiError.notFound('CANDIDATE_NOT_FOUND');
  const now = clock.now();
  const range = todayRange(now);
  const rounds = roundsTodayFor([candidateId], range).get(candidateId) ?? [];
  const openVisit = openVisitFor(candidateId);
  const verifs = verificationsToday(candidateId, range);
  const view = computeStateFor(candidateId, now);

  const photo = fileRef(c.registered_photo_file_id, user, req);
  const idDoc = fileRef(c.id_document_file_id, user, req);
  const viewed = [photo.url ? 'photo' : null, idDoc.url ? 'idDocument' : null].filter(Boolean);
  audit.log(
    {
      action: 'REGISTERED_FILES_VIEWED',
      entityType: 'Candidate',
      entityId: candidateId,
      actorId: user.id,
      candidateId,
      details: { files: viewed },
    },
    req,
  );

  return {
    serverTime: now.toISOString(),
    candidate: {
      id: c.id,
      name: c.full_name,
      position: c.position,
      phoneMasked: maskPhone(c.phone_last4),
      derivedState: view.state,
    },
    roundsToday: rounds.map(roundOut),
    registered: {
      photo,
      idDocument: { ...idDoc, type: c.id_document_type, typeOther: c.id_document_type_other },
    },
    verificationsToday: verifs.map((v) => ({
      id: v.id,
      decision: v.decision,
      reasonCode: v.reason_code,
      reason: v.reason,
      guardName: v.guard_name ?? null,
      at: v.decided_at,
    })),
    openVisit: openVisit ? { id: openVisit.id, checkInAt: openVisit.checked_in_at } : null,
    eligibility: eligibilityFor(c, rounds, openVisit, verifs),
  };
}

// ───────── T5.3 / T5.4 submit verification ─────────

export interface SubmitInput {
  candidateId: string;
  idempotencyKey: string;
  decision: VerificationDecision;
  reasonCode?: RejectionReasonCode;
  reason?: string;
  acknowledgePriorRejection?: boolean;
  livePhoto: Buffer;
  idPhoto?: Buffer;
}

function verificationResponse(v: VerificationRow, derivedState: CandidateState) {
  const visit = v.campus_visit_id ? db.get<VisitRow>('SELECT * FROM campus_visits WHERE id = ?', [v.campus_visit_id]) : undefined;
  return {
    verification: {
      id: v.id,
      decision: v.decision,
      reasonCode: v.reason_code,
      reason: v.reason,
      at: v.decided_at,
      guardId: v.guard_id,
      priorRejectionAcknowledged: v.prior_rejection_acknowledged === 1,
    },
    campusVisit: visit ? { id: visit.id, checkInAt: visit.checked_in_at } : null,
    derivedState,
  };
}

function findByIdempotency(guardId: string, key: string): VerificationRow | undefined {
  return db.get<VerificationRow>('SELECT * FROM verifications WHERE guard_id = ? AND idempotency_key = ?', [guardId, key]);
}

/** Returns { replay, body }. replay=true when the Idempotency-Key was already used by this guard. */
export function submitVerification(user: AuthUser, input: SubmitInput, req?: Request) {
  const existing = findByIdempotency(user.id, input.idempotencyKey);
  if (existing) {
    if (existing.candidate_id !== input.candidateId) {
      throw ApiError.conflict('IDEMPOTENCY_KEY_REUSED', null, 'This Idempotency-Key was already used for another candidate.');
    }
    return { replay: true, body: verificationResponse(existing, existing.decision === 'APPROVED' ? 'CHECKED_IN' : 'REJECTED_AT_GATE') };
  }

  try {
    return db.transaction(() => {
      // BEGIN IMMEDIATE holds the write lock: re-check everything inside the transaction.
      const again = findByIdempotency(user.id, input.idempotencyKey);
      if (again) return { replay: true, body: verificationResponse(again, again.decision === 'APPROVED' ? 'CHECKED_IN' : 'REJECTED_AT_GATE') };

      const c = loadCandidate(input.candidateId);
      if (!c) throw ApiError.notFound('CANDIDATE_NOT_FOUND');
      const now = clock.now();
      const nowIso = now.toISOString();
      const range = todayRange(now);
      const rounds = roundsTodayFor([c.id], range).get(c.id) ?? [];
      const openVisit = openVisitFor(c.id);
      const verifs = verificationsToday(c.id, range);

      if (openVisit) throw ApiError.conflict('ALREADY_CHECKED_IN', { visitId: openVisit.id, checkInAt: openVisit.checked_in_at }, 'The candidate is already checked in.');
      if (rounds.length === 0) throw ApiError.conflict('NOT_SCHEDULED_TODAY', null, 'The candidate has no interview round today. Contact HR.');

      const priorRejection = verifs.find((v) => v.decision === 'REJECTED');
      if (input.decision === 'APPROVED') {
        const missing: string[] = [];
        if (!fileUsable(c.registered_photo_file_id)) missing.push('photo');
        if (!fileUsable(c.id_document_file_id)) missing.push('idDocument');
        if (missing.length) throw ApiError.conflict('REGISTERED_FILES_MISSING', { missing }, 'The registered photo or ID is unavailable. Ask HR to re-upload.');
        if (!rounds.some((r) => r.status === 'SCHEDULED')) {
          throw ApiError.conflict('INTERVIEW_ALREADY_COMPLETE', null, "All of today's rounds are already done.");
        }
        if (priorRejection && !input.acknowledgePriorRejection) {
          throw ApiError.conflict(
            'PRIOR_REJECTION_NOT_ACKNOWLEDGED',
            { reasonCode: priorRejection.reason_code, at: priorRejection.decided_at, guardName: priorRejection.guard_name ?? null },
            'The candidate was rejected earlier today. Confirm you reviewed the earlier rejection.',
          );
        }
      }

      const verificationId = randomUUID();
      const live = storage.save({ kind: 'GATE_LIVE_PHOTO', data: input.livePhoto, uploadedBy: user.id, candidateId: c.id, req });
      const idp = input.idPhoto ? storage.save({ kind: 'GATE_ID_PHOTO', data: input.idPhoto, uploadedBy: user.id, candidateId: c.id, req }) : null;
      const acknowledged = input.decision === 'APPROVED' && !!priorRejection && !!input.acknowledgePriorRejection;
      db.run(
        `INSERT INTO verifications (id, candidate_id, guard_id, live_photo_file_id, gate_id_file_id, decision, reason_code, reason,
           prior_rejection_acknowledged, idempotency_key, decided_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          verificationId,
          c.id,
          user.id,
          live.id,
          idp?.id ?? null,
          input.decision,
          input.decision === 'REJECTED' ? input.reasonCode! : null,
          input.reason ?? null,
          acknowledged,
          input.idempotencyKey,
          nowIso,
          nowIso,
        ],
      );
      storage.attach(live.id, { candidateId: c.id, verificationId });
      if (idp) storage.attach(idp.id, { candidateId: c.id, verificationId });

      let visitId: string | null = null;
      if (input.decision === 'APPROVED') {
        visitId = randomUUID();
        db.run(
          `INSERT INTO campus_visits (id, candidate_id, verification_id, checked_in_at, checked_in_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [visitId, c.id, verificationId, nowIso, user.id, nowIso, nowIso],
        );
        db.run('UPDATE verifications SET campus_visit_id = ? WHERE id = ?', [visitId, verificationId]);
      }

      const state = recomputeCandidateState(c.id, { req, actorId: user.id });

      if (input.decision === 'APPROVED') {
        audit.log(
          {
            action: 'VERIFICATION_APPROVED',
            entityType: 'Verification',
            entityId: verificationId,
            actorId: user.id,
            candidateId: c.id,
            summary: `${c.full_name}: gate verification approved`,
            details: { candidateId: c.id, visitId, priorRejectionAcknowledged: acknowledged, priorRejectionId: priorRejection?.id ?? null },
          },
          req,
        );
        audit.log(
          {
            action: 'CHECK_IN',
            entityType: 'CampusVisit',
            entityId: visitId,
            actorId: user.id,
            candidateId: c.id,
            summary: `${c.full_name}: checked in`,
            details: { candidateId: c.id, verificationId },
          },
          req,
        );
        events.emit(
          'gate.checked_in',
          { campus_visit_id: visitId!, verification_id: verificationId, candidate_id: c.id, guard_user_id: user.id, checked_in_at: nowIso },
          { actorUserId: user.id },
        );
      } else {
        audit.log(
          {
            action: 'VERIFICATION_REJECTED',
            entityType: 'Verification',
            entityId: verificationId,
            actorId: user.id,
            candidateId: c.id,
            summary: `${c.full_name}: gate verification rejected`,
            details: { candidateId: c.id, reasonCode: input.reasonCode, reason: input.reason ?? null },
          },
          req,
        );
        const next = rounds.find((r) => r.status === 'SCHEDULED') ?? null;
        events.emit(
          'gate.rejected',
          {
            verification_id: verificationId,
            candidate: { candidate_id: c.id, name: c.full_name, email: decryptField(c.email_enc), position: c.position },
            guard_user_id: user.id,
            guard_name: user.name,
            reason: input.reason ?? REASON_LABELS[input.reasonCode!],
            reason_code: input.reasonCode!,
            rejected_at: nowIso,
            position: c.position,
            next_round: next
              ? { round_id: next.roundId, round_number: next.roundNumber, start_at: next.start, interviewer_name: next.interviewerName }
              : null,
            rounds_today: rounds.map((r) => ({ round_number: r.roundNumber, start_at: r.start, interviewer_id: r.interviewerId })),
          },
          { actorUserId: user.id },
        );
      }

      const row = db.get<VerificationRow>('SELECT * FROM verifications WHERE id = ?', [verificationId])!;
      return { replay: false, body: verificationResponse(row, state.state) };
    });
  } catch (err) {
    if (isConstraintError(err, 'campus_visits.candidate_id') || isConstraintError(err, 'uq_visits_one_open')) {
      throw ApiError.conflict('ALREADY_CHECKED_IN', null, 'The candidate is already checked in.');
    }
    if (isConstraintError(err, 'idempotency_key')) {
      const row = findByIdempotency(user.id, input.idempotencyKey);
      if (row) return { replay: true, body: verificationResponse(row, row.decision === 'APPROVED' ? 'CHECKED_IN' : 'REJECTED_AT_GATE') };
    }
    throw err;
  }
}

export const REASON_LABELS: Record<RejectionReasonCode, string> = {
  FACE_MISMATCH: 'Face does not match the registered photo',
  ID_DETAILS_MISMATCH: 'ID details do not match',
  NO_ID_PRESENTED: 'No ID presented',
  ID_DAMAGED_OR_SUSPECT: 'ID damaged or suspect',
  NOT_SCHEDULED: 'Not scheduled',
  OTHER: 'Other',
};

// ───────── T5.5 / T5.6 campus lists ─────────

export type VisitsView = 'on-campus' | 'done-still-on-campus';

export function listVisits(user: AuthUser, view: VisitsView) {
  const now = clock.now();
  const settings = getSettings();
  const range = todayRange(now);
  const visits = db.all<VisitRow & { name: string; position: string; photo_id: string | null; checked_in_by_name: string }>(
    `SELECT v.*, c.full_name AS name, c.position AS position, c.registered_photo_file_id AS photo_id, u.name AS checked_in_by_name
       FROM campus_visits v JOIN candidates c ON c.id = v.candidate_id JOIN users u ON u.id = v.checked_in_by
      WHERE v.checked_out_at IS NULL
      ORDER BY v.checked_in_at, v.rowid`,
  );
  const rounds = roundsTodayFor(visits.map((v) => v.candidate_id), range);
  const all = visits.map((v) => {
    const st = computeStateFor(v.candidate_id, now);
    const rs = rounds.get(v.candidate_id) ?? [];
    const current = rs.find((r) => r.status === 'SCHEDULED') ?? null;
    const thumb = fileRef(v.photo_id, user, undefined, false);
    const interviewComplete = st.complete;
    return {
      visitId: v.id,
      candidateId: v.candidate_id,
      name: v.name,
      position: v.position,
      thumbnailUrl: thumb.url,
      thumbnailPurged: thumb.purged,
      checkInAt: v.checked_in_at,
      checkedInByName: v.checked_in_by_name,
      derivedState: st.state,
      interviewComplete,
      completedAt: interviewComplete ? st.interviewCompletedAt : null,
      /** max(completedAt, checkInAt) — the overstay clock anchor (spec 00 §4.5). */
      completionClockStart:
        interviewComplete && st.interviewCompletedAt
          ? new Date(Math.max(Date.parse(st.interviewCompletedAt), Date.parse(v.checked_in_at))).toISOString()
          : null,
      minutesSinceCompletion: interviewComplete ? st.minutesSinceCompletion : null,
      overstay: interviewComplete ? st.overstay === true : false,
      overstayAlertSentAt: v.overstay_alert_sent_at,
      currentOrNextRound: current ? roundOut(current) : null,
      roundsToday: rs.map(roundOut),
    };
  });
  const done = all.filter((v) => v.interviewComplete);
  const counts = { onCampus: all.length, doneStillOnCampus: done.length, overstay: done.filter((v) => v.overstay).length };
  const items =
    view === 'on-campus'
      ? all
      : [...done].sort(
          (a, b) =>
            Number(b.overstay) - Number(a.overstay) ||
            (b.minutesSinceCompletion ?? 0) - (a.minutesSinceCompletion ?? 0) ||
            (a.completedAt ?? '').localeCompare(b.completedAt ?? ''),
        );
  return { serverTime: now.toISOString(), overstayThresholdMinutes: settings.overstayThresholdMinutes, counts, items };
}

// ───────── T5.7 check-out ─────────

export function checkOut(user: AuthUser, visitId: string, input: { confirmEarly?: boolean; note?: string | null }, req?: Request) {
  return db.transaction(() => {
    const v = db.get<VisitRow & { name: string }>(
      'SELECT v.*, c.full_name AS name FROM campus_visits v JOIN candidates c ON c.id = v.candidate_id WHERE v.id = ?',
      [visitId],
    );
    if (!v) throw ApiError.notFound('VISIT_NOT_FOUND');
    if (v.checked_out_at) {
      throw ApiError.conflict('ALREADY_CHECKED_OUT', { checkOutAt: v.checked_out_at, checkoutType: v.checkout_type }, 'This visit is already checked out.');
    }
    const st = computeStateFor(v.candidate_id);
    const note = input.note?.trim() || null;
    let type: CheckoutType = 'NORMAL';
    if (!st.complete) {
      if (input.confirmEarly !== true || !note || note.length < 5) {
        throw ApiError.conflict(
          'EARLY_CHECKOUT_NOT_CONFIRMED',
          { derivedState: st.state },
          'The interview is not complete. Confirm the early check-out and add a note (5–500 characters).',
        );
      }
      type = 'EARLY';
    }
    const now = clock.nowIso();
    const res = db.run(
      `UPDATE campus_visits SET checked_out_at = ?, checked_out_by = ?, checkout_type = ?, checkout_note = ?, updated_at = ?
        WHERE id = ? AND checked_out_at IS NULL`,
      [now, user.id, type, note, now, visitId],
    );
    if (res.changes !== 1) throw ApiError.conflict('ALREADY_CHECKED_OUT', null, 'This visit is already checked out.');
    const after = recomputeCandidateState(v.candidate_id, { req, actorId: user.id });
    audit.log(
      {
        action: 'CHECK_OUT',
        entityType: 'CampusVisit',
        entityId: visitId,
        actorId: user.id,
        candidateId: v.candidate_id,
        summary: `${v.name}: checked out${type === 'EARLY' ? ' early' : ''}`,
        details: { candidateId: v.candidate_id, checkoutType: type, note: type === 'EARLY' ? note : null },
      },
      req,
    );
    events.emit(
      'visit.checked_out',
      { campus_visit_id: visitId, candidate_id: v.candidate_id, checked_out_at: now, guard_user_id: user.id, checkout_type: type },
      { actorUserId: user.id },
    );
    return { visitId, checkOutAt: now, checkoutType: type, derivedState: after.state };
  });
}
