// M4 — Interviewer workflow: business logic (spec 04). Routes live in routes.ts.
//
// Every write runs in ONE db.transaction(): the round update, the FAIL cascade (auto-cancel the other
// SCHEDULED rounds + free their slots), audit rows, recomputeCandidateState() and the outbox events.
// Events are delivered after commit by the core event bus.
//
// Decisions applied (specs/README.md): result is MANDATORY on COMPLETED (OQ-5); 24 h correction window
// with an HR override after it (OQ-15); the candidate is not emailed about auto-cancellations (OQ-16, D4:
// we emit round.cancelled with reason 'AUTO_AFTER_FAIL' and M6 emails only the interviewer); interviewers
// see the registered photo only (D9).

import type { Request } from 'express';
import {
  ApiError,
  audit,
  campusDayRange,
  clock,
  db,
  decryptField,
  events,
  getSettings,
  recomputeCandidateState,
  storage,
  type AuthUser,
  type CandidateState,
  type CompletionReason,
  type Role,
  type RoundResult,
  type RoundStatus,
} from '../../core';

// ───────── row types ─────────

interface RoundJoinRow {
  id: string;
  candidate_id: string;
  slot_id: string;
  round_number: number;
  status: RoundStatus;
  result: RoundResult | null;
  feedback: string | null;
  no_show_note: string | null;
  completed_at: string | null;
  completed_by: string | null;
  last_corrected_at: string | null;
  cancel_reason_code: string | null;
  version: number;
  start_at: string;
  end_at: string;
  slot_status: string;
  interviewer_id: string;
  interviewer_name: string;
  candidate_name: string;
  candidate_position: string;
  candidate_state: CandidateState;
}

const ROUND_SELECT = `
  SELECT r.id, r.candidate_id, r.slot_id, r.round_number, r.status, r.result, r.feedback, r.no_show_note,
         r.completed_at, r.completed_by, r.last_corrected_at, r.cancel_reason_code, r.version,
         s.start_at, s.end_at, s.status AS slot_status, s.interviewer_id, u.name AS interviewer_name,
         c.full_name AS candidate_name, c.position AS candidate_position, c.state AS candidate_state
    FROM interview_rounds r
    JOIN slots s ON s.id = r.slot_id
    JOIN users u ON u.id = s.interviewer_id
    JOIN candidates c ON c.id = r.candidate_id`;

function loadRound(roundId: string): RoundJoinRow | undefined {
  return db.get<RoundJoinRow>(`${ROUND_SELECT} WHERE r.id = ?`, [roundId]);
}

// ───────── DTOs ─────────

export interface RoundDto {
  roundId: string;
  roundNumber: number;
  totalRounds: number;
  /** Other SCHEDULED rounds of the same candidate (drives the FAIL warning). */
  otherScheduledRounds: number;
  status: RoundStatus;
  result: RoundResult | null;
  slot: { id: string; start: string; end: string };
  candidate: { id: string; name: string; position: string; derivedState: CandidateState };
  interviewerName: string;
  feedback: string | null;
  noShowNote: string | null;
  outcomeRecordedAt: string | null;
  outcomeRecordedBy: string | null;
  lastCorrectedAt: string | null;
  cancelReasonCode: string | null;
  canRecordOutcome: boolean;
  canCorrect: boolean;
  /** Last instant a correction is accepted (null when not resolved). */
  correctableUntil: string | null;
  version: number;
}

function windowMs(): number {
  return getSettings().outcomeCorrectionWindowHours * 3_600_000;
}

function correctableUntil(r: Pick<RoundJoinRow, 'status' | 'completed_at'>): string | null {
  if ((r.status !== 'COMPLETED' && r.status !== 'NO_SHOW') || !r.completed_at) return null;
  return new Date(new Date(r.completed_at).getTime() + windowMs()).toISOString();
}

function otherScheduledOf(candidateId: string, roundId: string): number {
  return db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM interview_rounds WHERE candidate_id = ? AND status = 'SCHEDULED' AND id <> ?`, [candidateId, roundId])?.n ?? 0;
}

function totalRoundsOf(candidateId: string): number {
  return db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM interview_rounds WHERE candidate_id = ? AND status <> 'CANCELLED'`, [candidateId])?.n ?? 0;
}

/** Shape a round for a given viewer (feedback / note only for the viewer's own rounds). */
function toDto(r: RoundJoinRow, viewerId: string, now = clock.now()): RoundDto {
  const mine = r.interviewer_id === viewerId;
  const until = correctableUntil(r);
  return {
    roundId: r.id,
    roundNumber: r.round_number,
    totalRounds: totalRoundsOf(r.candidate_id),
    otherScheduledRounds: otherScheduledOf(r.candidate_id, r.id),
    status: r.status,
    result: r.result,
    slot: { id: r.slot_id, start: r.start_at, end: r.end_at },
    candidate: { id: r.candidate_id, name: r.candidate_name, position: r.candidate_position, derivedState: r.candidate_state },
    interviewerName: r.interviewer_name,
    feedback: mine ? r.feedback : null,
    noShowNote: mine ? r.no_show_note : null,
    outcomeRecordedAt: r.completed_at,
    outcomeRecordedBy: r.completed_by,
    lastCorrectedAt: r.last_corrected_at,
    cancelReasonCode: r.cancel_reason_code,
    canRecordOutcome: mine && r.status === 'SCHEDULED' && now.getTime() >= new Date(r.start_at).getTime(),
    canCorrect: mine && !!until && now.getTime() < new Date(until).getTime(),
    correctableUntil: until,
    version: r.version,
  };
}

// ───────── T4.1 list ─────────

export type RoundScope = 'upcoming' | 'needs_outcome' | 'past';

export function listMyRounds(
  user: AuthUser,
  q: { scope: RoundScope; from?: string; to?: string; page: number; pageSize: number },
): { items: RoundDto[]; page: number; pageSize: number; total: number; counts: { upcoming: number; needs_outcome: number } } {
  const now = clock.now();
  const nowIso = now.toISOString();
  const tz = getSettings().campusTimezone;
  const where: string[] = ['s.interviewer_id = :me'];
  const params: Record<string, string | number> = { me: user.id };
  if (q.scope !== 'past') params.now = nowIso;
  let order = 's.start_at ASC';
  if (q.scope === 'upcoming') where.push(`r.status = 'SCHEDULED'`, 's.start_at >= :now');
  else if (q.scope === 'needs_outcome') where.push(`r.status = 'SCHEDULED'`, 's.start_at < :now');
  else {
    where.push(`r.status IN ('COMPLETED','NO_SHOW','CANCELLED')`);
    order = 's.start_at DESC';
    if (!q.from && !q.to) {
      params.pastFrom = new Date(now.getTime() - 30 * 86_400_000).toISOString();
      where.push('s.start_at >= :pastFrom');
    }
  }
  if (q.from) {
    params.from = campusDayRange(q.from, tz).start.toISOString();
    where.push('s.start_at >= :from');
  }
  if (q.to) {
    params.to = campusDayRange(q.to, tz).end.toISOString();
    where.push('s.start_at < :to');
  }
  const whereSql = where.join(' AND ');
  const total = db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM interview_rounds r JOIN slots s ON s.id = r.slot_id WHERE ${whereSql}`,
    params,
  )?.n ?? 0;
  const rows = db.all<RoundJoinRow>(`${ROUND_SELECT} WHERE ${whereSql} ORDER BY ${order} LIMIT :limit OFFSET :offset`, {
    ...params,
    limit: q.pageSize,
    offset: (q.page - 1) * q.pageSize,
  });
  const countRow = db.get<{ upcoming: number; needs: number }>(
    `SELECT SUM(CASE WHEN s.start_at >= :now THEN 1 ELSE 0 END) AS upcoming,
            SUM(CASE WHEN s.start_at < :now THEN 1 ELSE 0 END) AS needs
       FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
      WHERE s.interviewer_id = :me AND r.status = 'SCHEDULED'`,
    { me: user.id, now: nowIso },
  );
  return {
    items: rows.map((r) => toDto(r, user.id, now)),
    page: q.page,
    pageSize: q.pageSize,
    total,
    counts: { upcoming: countRow?.upcoming ?? 0, needs_outcome: countRow?.needs ?? 0 },
  };
}

// ───────── T4.2 candidate detail (D9: photo only, no contact / ID data) ─────────

export interface InterviewerCandidateDetail {
  id: string;
  name: string;
  position: string;
  derivedState: CandidateState;
  photoUrl: string | null;
  photoExpiresAt: string | null;
  photoRemoved: boolean;
  rounds: Array<RoundDto & { isMine: boolean; start: string }>;
  interviewCompletedAt: string | null;
  completionReason: CompletionReason | null;
}

export function getCandidateForInterviewer(user: AuthUser, candidateId: string, req?: Request): InterviewerCandidateDetail {
  const c = db.get<{
    id: string;
    full_name: string;
    position: string;
    state: CandidateState;
    registered_photo_file_id: string | null;
    interview_completed_at: string | null;
    completion_reason: CompletionReason | null;
  }>(
    `SELECT id, full_name, position, state, registered_photo_file_id, interview_completed_at, completion_reason
       FROM candidates WHERE id = ?`,
    [candidateId],
  );
  if (!c) throw ApiError.notFound('CANDIDATE_NOT_FOUND');
  const assigned = db.get(
    `SELECT 1 FROM interview_rounds r JOIN slots s ON s.id = r.slot_id WHERE r.candidate_id = ? AND s.interviewer_id = ? LIMIT 1`,
    [candidateId, user.id],
  );
  if (!assigned) throw new ApiError(403, 'NOT_ASSIGNED_INTERVIEWER', null, 'You have no round with this candidate.');

  let photoUrl: string | null = null;
  let photoExpiresAt: string | null = null;
  let photoRemoved = false;
  if (c.registered_photo_file_id) {
    try {
      const link = storage.issueSignedUrl(c.registered_photo_file_id, user, { req });
      photoUrl = link.url;
      photoExpiresAt = link.expiresAt;
    } catch (err) {
      if (err instanceof ApiError && err.status === 410) photoRemoved = true;
      else if (!(err instanceof ApiError)) throw err;
    }
  } else {
    photoRemoved = true;
  }

  const now = clock.now();
  const rows = db.all<RoundJoinRow>(`${ROUND_SELECT} WHERE r.candidate_id = ? ORDER BY r.round_number, s.start_at`, [candidateId]);
  return {
    id: c.id,
    name: c.full_name,
    position: c.position,
    derivedState: c.state,
    photoUrl,
    photoExpiresAt,
    photoRemoved,
    rounds: rows.map((r) => ({ ...toDto(r, user.id, now), isMine: r.interviewer_id === user.id, start: r.start_at })),
    interviewCompletedAt: c.interview_completed_at,
    completionReason: c.completion_reason,
  };
}

// ───────── shared write helpers ─────────

export interface OutcomeResponse extends Omit<RoundDto, 'candidate'> {
  candidate: {
    id: string;
    name: string;
    position: string;
    derivedState: CandidateState;
    interviewCompletedAt: string | null;
    completionReason: CompletionReason | null;
  };
  autoCancelledRoundIds: string[];
  notice: string | null;
}

interface Actor {
  id: string;
  name: string;
  role: Role;
}

function actorOf(user: AuthUser): Actor {
  return { id: user.id, name: user.name, role: user.role };
}

/** Load the round for a write; 404 / 403 (when `requireAssigned`) checks. */
function loadForWrite(roundId: string, user: AuthUser, requireAssigned: boolean): RoundJoinRow {
  const r = loadRound(roundId);
  if (!r) throw ApiError.notFound('ROUND_NOT_FOUND');
  if (requireAssigned && r.interviewer_id !== user.id) {
    throw new ApiError(403, 'NOT_ASSIGNED_INTERVIEWER', null, 'You are not the interviewer for this round.');
  }
  return r;
}

function checkVersion(r: RoundJoinRow, version: number): void {
  if (r.version !== version) throw ApiError.conflict('VERSION_CONFLICT', { currentVersion: r.version });
}

/**
 * FAIL partway (spec 04 §6.2, D4): cancel every other SCHEDULED round of the candidate, free its slot,
 * audit ROUND_AUTO_CANCELLED + SLOT_FREED, emit round.cancelled (reason AUTO_AFTER_FAIL).
 * Must run inside the caller's transaction; any SQL failure rolls the whole outcome back (AC14).
 */
export function cancelRemainingAfterFail(triggering: RoundJoinRow, actor: Actor, req?: Request): string[] {
  const now = clock.nowIso();
  const others = db.all<RoundJoinRow & { interviewer_email: string }>(
    `${ROUND_SELECT.replace('u.name AS interviewer_name', 'u.name AS interviewer_name, u.email AS interviewer_email')}
      WHERE r.candidate_id = ? AND r.status = 'SCHEDULED' AND r.id <> ? ORDER BY r.round_number`,
    [triggering.candidate_id, triggering.id],
  );
  if (others.length === 0) return [];
  const cand = db.get<{ email_enc: string }>('SELECT email_enc FROM candidates WHERE id = ?', [triggering.candidate_id])!;
  const candidateEmail = decryptField(cand.email_enc);
  const ids: string[] = [];
  for (const o of others) {
    const upd = db.run(
      `UPDATE interview_rounds
          SET status = 'CANCELLED', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, cancel_reason_code = 'AUTO_AFTER_FAIL',
              version = version + 1, updated_at = ?
        WHERE id = ? AND status = 'SCHEDULED'`,
      [now, actor.id, `Cancelled automatically after FAIL in round ${triggering.round_number}`, now, o.id],
    );
    if (upd.changes === 0) continue;
    ids.push(o.id);
    audit.log(
      {
        action: 'ROUND_AUTO_CANCELLED',
        entityType: 'InterviewRound',
        entityId: o.id,
        actorId: actor.id,
        actorRole: actor.role,
        candidateId: o.candidate_id,
        summary: `${o.candidate_name}: round ${o.round_number} auto-cancelled after FAIL in round ${triggering.round_number}`,
        details: { via: 'AUTO_AFTER_FAIL', triggeringRoundId: triggering.id, roundNumber: o.round_number, slotId: o.slot_id },
      },
      req,
    );
    // Release the slot BOOKED → FREE (same effect as M2 releaseSlot / an HR cancel). The slot of a SCHEDULED
    // round is BOOKED; if it is not (e.g. cancelled by HR already) there is nothing to free.
    const freed = db.run(`UPDATE slots SET status = 'FREE', version = version + 1, updated_at = ? WHERE id = ? AND status = 'BOOKED'`, [now, o.slot_id]);
    if (freed.changes > 0) {
      audit.log(
        {
          action: 'SLOT_FREED',
          entityType: 'Slot',
          entityId: o.slot_id,
          actorId: actor.id,
          actorRole: actor.role,
          candidateId: o.candidate_id,
          details: { via: 'AUTO_AFTER_FAIL', roundId: o.id, interviewerId: o.interviewer_id },
        },
        req,
      );
    }
    events.emit(
      'round.cancelled',
      {
        round_id: o.id,
        round_number: o.round_number,
        candidate: { candidate_id: o.candidate_id, name: o.candidate_name, email: candidateEmail, position: o.candidate_position },
        slot: {
          slot_id: o.slot_id,
          interviewer_user_id: o.interviewer_id,
          interviewer_name: o.interviewer_name,
          interviewer_email: o.interviewer_email,
          start_at: o.start_at,
          end_at: o.end_at,
        },
        reason: 'AUTO_AFTER_FAIL',
        cancel_reason_code: 'AUTO_AFTER_FAIL',
        triggering_round_id: triggering.id,
        actor,
      },
      { actorUserId: actor.id },
    );
  }
  if (ids.length > 0) storage.recomputePurgeAfter(triggering.candidate_id);
  return ids;
}

function buildResponse(roundId: string, viewerId: string, autoCancelledRoundIds: string[], notice: string | null = null): OutcomeResponse {
  const r = loadRound(roundId)!;
  const c = db.get<{ interview_completed_at: string | null; completion_reason: CompletionReason | null }>(
    'SELECT interview_completed_at, completion_reason FROM candidates WHERE id = ?',
    [r.candidate_id],
  )!;
  const dto = toDto(r, viewerId);
  return {
    ...dto,
    candidate: { ...dto.candidate, interviewCompletedAt: c.interview_completed_at, completionReason: c.completion_reason },
    autoCancelledRoundIds,
    notice,
  };
}

// ───────── T4.3 complete ─────────

export function completeRound(
  user: AuthUser,
  roundId: string,
  body: { result: RoundResult; feedback: string | null; version: number },
  req?: Request,
): OutcomeResponse {
  const autoCancelled = db.transaction(() => {
    const r = loadForWrite(roundId, user, true);
    if (r.status !== 'SCHEDULED') throw ApiError.conflict('ROUND_NOT_SCHEDULED', { status: r.status }, 'This round already has an outcome or was cancelled.');
    checkVersion(r, body.version);
    const now = clock.now();
    if (now.getTime() < new Date(r.start_at).getTime()) {
      throw ApiError.unprocessable('ROUND_NOT_STARTED', { availableFrom: r.start_at }, 'The outcome can be recorded from the slot start time.');
    }
    const nowIso = now.toISOString();
    const upd = db.run(
      `UPDATE interview_rounds
          SET status = 'COMPLETED', result = ?, feedback = ?, no_show_note = NULL, completed_at = ?, completed_by = ?,
              version = version + 1, updated_at = ?
        WHERE id = ? AND version = ? AND status = 'SCHEDULED'`,
      [body.result, body.feedback, nowIso, user.id, nowIso, roundId, body.version],
    );
    if (upd.changes === 0) throw ApiError.conflict('VERSION_CONFLICT');
    audit.log(
      {
        action: 'ROUND_COMPLETED',
        entityType: 'InterviewRound',
        entityId: roundId,
        candidateId: r.candidate_id,
        summary: `${r.candidate_name}: round ${r.round_number} completed (${body.result})`,
        details: { result: body.result, roundNumber: r.round_number, feedbackProvided: !!body.feedback },
      },
      req,
    );
    const cancelled = body.result === 'FAIL' ? cancelRemainingAfterFail(r, actorOf(user), req) : [];
    recomputeCandidateState(r.candidate_id, { req, actorId: user.id });
    events.emit(
      'round.completed',
      { round_id: roundId, candidate_id: r.candidate_id, interviewer_id: user.id, result: body.result, at: nowIso },
      { actorUserId: user.id },
    );
    return cancelled;
  });
  return buildResponse(roundId, user.id, autoCancelled);
}

// ───────── T4.4 no-show ─────────

export function markNoShow(user: AuthUser, roundId: string, body: { note: string | null; version: number }, req?: Request): OutcomeResponse {
  db.transaction(() => {
    const r = loadForWrite(roundId, user, true);
    if (r.status !== 'SCHEDULED') throw ApiError.conflict('ROUND_NOT_SCHEDULED', { status: r.status }, 'This round already has an outcome or was cancelled.');
    checkVersion(r, body.version);
    const now = clock.now();
    if (now.getTime() < new Date(r.start_at).getTime()) {
      throw ApiError.unprocessable('ROUND_NOT_STARTED', { availableFrom: r.start_at }, 'The outcome can be recorded from the slot start time.');
    }
    const nowIso = now.toISOString();
    const upd = db.run(
      `UPDATE interview_rounds
          SET status = 'NO_SHOW', result = NULL, no_show_note = ?, completed_at = ?, completed_by = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ? AND status = 'SCHEDULED'`,
      [body.note, nowIso, user.id, nowIso, roundId, body.version],
    );
    if (upd.changes === 0) throw ApiError.conflict('VERSION_CONFLICT');
    audit.log(
      {
        action: 'ROUND_NO_SHOW',
        entityType: 'InterviewRound',
        entityId: roundId,
        candidateId: r.candidate_id,
        summary: `${r.candidate_name}: round ${r.round_number} marked no-show`,
        details: { roundNumber: r.round_number, noteProvided: !!body.note, candidateStateAtRecord: r.candidate_state },
      },
      req,
    );
    recomputeCandidateState(r.candidate_id, { req, actorId: user.id });
    events.emit('round.no_show', { round_id: roundId, candidate_id: r.candidate_id, interviewer_id: user.id, at: nowIso }, { actorUserId: user.id });
  });
  return buildResponse(roundId, user.id, []);
}

// ───────── correction (spec 04 §6.4) and HR override (OQ-15) ─────────

export interface CorrectionBody {
  status: 'COMPLETED' | 'NO_SHOW';
  result: RoundResult | null;
  feedback: string | null;
  note?: string | null;
  correctionReason: string;
  version: number;
}

export const RESTORE_NOTICE = 'Cancelled rounds are not restored; ask HR to rebook.';

export function correctOutcome(user: AuthUser, roundId: string, body: CorrectionBody, opts: { override: boolean; req?: Request }): OutcomeResponse {
  const req = opts.req;
  const out = db.transaction(() => {
    const r = loadForWrite(roundId, user, !opts.override);
    if (r.status !== 'COMPLETED' && r.status !== 'NO_SHOW') {
      throw ApiError.conflict('ROUND_NOT_RESOLVED', { status: r.status }, 'Only a completed or no-show round can be corrected.');
    }
    checkVersion(r, body.version);
    const now = clock.now();
    if (!opts.override) {
      const until = correctableUntil(r)!;
      if (now.getTime() >= new Date(until).getTime()) {
        throw ApiError.unprocessable('CORRECTION_WINDOW_CLOSED', { closedAt: until }, 'The correction window has closed. Ask HR to correct it.');
      }
    }
    const nowIso = now.toISOString();
    const newResult = body.status === 'COMPLETED' ? body.result : null;
    const newFeedback = body.status === 'COMPLETED' ? body.feedback : null;
    const newNote = body.status === 'NO_SHOW' ? (body.note !== undefined ? body.note : r.no_show_note) : null;
    const upd = db.run(
      `UPDATE interview_rounds
          SET status = ?, result = ?, feedback = ?, no_show_note = ?, last_corrected_at = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ? AND status IN ('COMPLETED','NO_SHOW')`,
      [body.status, newResult, newFeedback, newNote, nowIso, nowIso, roundId, body.version],
    );
    if (upd.changes === 0) throw ApiError.conflict('VERSION_CONFLICT');
    const before = { status: r.status, result: r.result };
    const after = { status: body.status as RoundStatus, result: newResult };
    audit.log(
      {
        action: 'ROUND_OUTCOME_CORRECTED',
        entityType: 'InterviewRound',
        entityId: roundId,
        candidateId: r.candidate_id,
        summary: `${r.candidate_name}: round ${r.round_number} outcome corrected${opts.override ? ' (HR override)' : ''}`,
        details: {
          before,
          after,
          reason: body.correctionReason,
          feedbackChanged: (r.feedback ?? null) !== (newFeedback ?? null),
          noteChanged: (r.no_show_note ?? null) !== (newNote ?? null),
          override: opts.override,
          roundNumber: r.round_number,
        },
      },
      req,
    );
    const wasFail = r.status === 'COMPLETED' && r.result === 'FAIL';
    const isFail = body.status === 'COMPLETED' && newResult === 'FAIL';
    const cancelled = isFail && !wasFail ? cancelRemainingAfterFail(r, actorOf(user), req) : [];
    let notice: string | null = null;
    if (wasFail && !isFail) {
      const autoCancelled = db.get(
        `SELECT 1 FROM interview_rounds WHERE candidate_id = ? AND cancel_reason_code = 'AUTO_AFTER_FAIL' LIMIT 1`,
        [r.candidate_id],
      );
      if (autoCancelled) notice = RESTORE_NOTICE;
    }
    recomputeCandidateState(r.candidate_id, { req, actorId: user.id });
    events.emit(
      'round.outcome_corrected',
      { round_id: roundId, candidate_id: r.candidate_id, before, after, reason: body.correctionReason },
      { actorUserId: user.id },
    );
    return { cancelled, notice };
  });
  return buildResponse(roundId, user.id, out.cancelled, out.notice);
}
