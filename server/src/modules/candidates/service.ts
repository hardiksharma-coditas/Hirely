// M3 scheduling service: book / reschedule / cancel rounds (T3.3–T3.6) and the bookable-slot query.
// Every write runs in ONE db transaction with: the M2 slot flip (reserveSlot / releaseSlot), the round
// row, the audit entry, recomputeCandidateState (D2) and the outbox event (06 §4).
//
// Internal API (used by M2's cascade cancel, registered via setRoundCascadeCanceller):
//   cancelRound(roundId, reason, actorUserId, { code: 'SLOT_CASCADE', keepSlot: true })
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import {
  ApiError,
  audit,
  campusDate,
  clock,
  db,
  events,
  getCandidateStateView,
  getSettings,
  recomputeCandidateState,
  storage,
  type RoundCancelCode,
} from '../../core';
import { getSlotRow, releaseSlot, reserveSlot } from '../slots/service';
import {
  actorRef,
  candidateRef,
  getRoundJoin,
  hasLiveFiles,
  requireCandidate,
  roundView,
  slotRef,
  type CandidateDbRow,
  type RoundJoinRow,
  type RoundView,
} from './common';

interface SlotInfo {
  id: string;
  interviewer_id: string;
  interviewer_name: string;
  interviewer_email: string;
  interviewer_active: number;
  interviewer_role: string;
  start_at: string;
  end_at: string;
  status: string;
}

function loadSlot(slotId: string): SlotInfo | undefined {
  return db.get<SlotInfo>(
    `SELECT s.id, s.interviewer_id, u.name AS interviewer_name, u.email AS interviewer_email, u.active AS interviewer_active,
            u.role AS interviewer_role, s.start_at, s.end_at, s.status
       FROM slots s JOIN users u ON u.id = s.interviewer_id WHERE s.id = ?`,
    [slotId],
  );
}

interface CandidateContext {
  rounds: Array<{ id: string; round_number: number; status: string; result: string | null; start_at: string; end_at: string }>;
  checkedOutDays: Set<string>;
  latestRejectionDay: string | null;
  tz: string;
}

function loadContext(candidateId: string): CandidateContext {
  const tz = getSettings().campusTimezone;
  const rounds = db.all<CandidateContext['rounds'][number]>(
    `SELECT r.id, r.round_number, r.status, r.result, s.start_at, s.end_at
       FROM interview_rounds r JOIN slots s ON s.id = r.slot_id WHERE r.candidate_id = ? ORDER BY r.round_number`,
    [candidateId],
  );
  const visits = db.all<{ checked_out_at: string }>('SELECT checked_out_at FROM campus_visits WHERE candidate_id = ? AND checked_out_at IS NOT NULL', [candidateId]);
  const latest = db.get<{ decision: string; decided_at: string }>(
    'SELECT decision, decided_at FROM verifications WHERE candidate_id = ? ORDER BY decided_at DESC LIMIT 1',
    [candidateId],
  );
  return {
    rounds,
    checkedOutDays: new Set(visits.map((v) => campusDate(v.checked_out_at, tz))),
    latestRejectionDay: latest?.decision === 'REJECTED' ? campusDate(latest.decided_at, tz) : null,
    tz,
  };
}

/**
 * Slot-level rules for this candidate (B3, B5, B10, OQ-12). Returns an error code or null.
 * `moving` = the round being rescheduled (ignored for overlap; its neighbours bound the order check).
 */
function slotProblem(ctx: CandidateContext, slot: { start_at: string; end_at: string }, moving?: { id: string; round_number: number }): { code: string; message: string } | null {
  const others = ctx.rounds.filter((r) => r.id !== moving?.id && r.status !== 'CANCELLED');
  const overlaps = others.some((r) => r.status === 'SCHEDULED' && r.start_at < slot.end_at && slot.start_at < r.end_at);
  if (overlaps) return { code: 'CANDIDATE_TIME_CONFLICT', message: 'The candidate already has a round at this time.' };
  if (moving) {
    const prevEnd = others.filter((r) => r.round_number < moving.round_number).reduce<string | null>((m, r) => (!m || r.end_at > m ? r.end_at : m), null);
    const nextStart = others.filter((r) => r.round_number > moving.round_number).reduce<string | null>((m, r) => (!m || r.start_at < m ? r.start_at : m), null);
    if ((prevEnd && slot.start_at < prevEnd) || (nextStart && slot.end_at > nextStart)) {
      return { code: 'ROUND_ORDER_CONFLICT', message: `Round ${moving.round_number} must stay between the previous and next rounds.` };
    }
  } else {
    const lastEnd = others.reduce<string | null>((m, r) => (!m || r.end_at > m ? r.end_at : m), null);
    if (lastEnd && new Date(slot.start_at).getTime() < new Date(lastEnd).getTime()) {
      return { code: 'ROUND_ORDER_CONFLICT', message: 'A new round must start after the candidate’s latest round ends.' };
    }
  }
  const day = campusDate(slot.start_at, ctx.tz);
  if (ctx.checkedOutDays.has(day)) {
    return { code: 'CANDIDATE_ALREADY_CHECKED_OUT', message: 'The candidate has already checked out that day. Book a later day.' };
  }
  if (ctx.latestRejectionDay && day <= ctx.latestRejectionDay) {
    return { code: 'CANDIDATE_REJECTED_AT_GATE', message: 'The candidate was rejected at the gate. Rebook them for a later day.' };
  }
  return null;
}

/** Candidate-level rules (B6). */
function candidateProblem(c: CandidateDbRow, ctx: CandidateContext): { code: string; message: string } | null {
  if (ctx.rounds.some((r) => r.status === 'COMPLETED' && r.result === 'FAIL')) {
    return { code: 'CANDIDATE_REJECTED', message: 'The candidate failed a round and cannot be booked again.' };
  }
  if (!hasLiveFiles(c)) {
    return { code: 'CANDIDATE_FILES_MISSING', message: 'Upload a new photo and ID (with consent) before booking.' };
  }
  return null;
}

/** B1 checks with specific codes (reserveSlot repeats them atomically). */
function checkSlotBookable(slot: SlotInfo | undefined, slotId: string): SlotInfo {
  if (!slot) throw ApiError.notFound('SLOT_NOT_FOUND', { slotId }, 'Slot not found.');
  if (slot.status !== 'FREE') throw ApiError.conflict('SLOT_NOT_AVAILABLE', { slotId, reason: 'NOT_FREE' }, 'This slot was just taken — pick another.');
  if (slot.start_at <= clock.nowIso()) throw ApiError.conflict('SLOT_IN_PAST', { slotId }, 'This slot has already started.');
  if (!slot.interviewer_active || slot.interviewer_role !== 'INTERVIEWER') {
    throw ApiError.conflict('INTERVIEWER_INACTIVE', { slotId }, 'The interviewer for this slot is no longer active.');
  }
  return slot;
}

function throwProblem(p: { code: string; message: string } | null): void {
  if (p) throw ApiError.conflict(p.code, null, p.message);
}

function onCampus(candidateId: string): boolean {
  return getCandidateStateView(candidateId).onCampus;
}

// ───────── book (T3.3) ─────────

export function bookRound(candidateId: string, slotId: string, actorUserId: string, opts: { req?: Request; idempotencyKey?: string } = {}): { round: RoundView; replayed: boolean } {
  return db.transaction(() => {
    if (opts.idempotencyKey) {
      const prior = db.get<{ round_id: string; candidate_id: string }>(
        'SELECT round_id, candidate_id FROM candidate_booking_idempotency WHERE user_id = ? AND idem_key = ?',
        [actorUserId, opts.idempotencyKey],
      );
      if (prior) {
        if (prior.candidate_id !== candidateId) throw ApiError.conflict('IDEMPOTENCY_KEY_REUSED', null, 'This Idempotency-Key was used for another request.');
        return { round: roundView(getRoundJoin(prior.round_id)!), replayed: true };
      }
    }
    const c = requireCandidate(candidateId);
    const slot = checkSlotBookable(loadSlot(slotId), slotId);
    const ctx = loadContext(candidateId);
    throwProblem(candidateProblem(c, ctx));
    throwProblem(slotProblem(ctx, slot));
    const wasOnCampus = onCampus(candidateId);

    const roundId = randomUUID();
    reserveSlot(slotId, roundId, actorUserId); // atomic FREE → BOOKED (throws SLOT_NOT_AVAILABLE on a lost race)
    const roundNumber =
      (db.get<{ n: number | null }>(`SELECT MAX(round_number) AS n FROM interview_rounds WHERE candidate_id = ? AND status <> 'CANCELLED'`, [candidateId])?.n ?? 0) + 1;
    const now = clock.nowIso();
    db.run(
      `INSERT INTO interview_rounds (id, candidate_id, slot_id, round_number, status, booked_by, booked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'SCHEDULED', ?, ?, ?, ?)`,
      [roundId, candidateId, slotId, roundNumber, actorUserId, now, now, now],
    );
    if (opts.idempotencyKey) {
      db.run('INSERT INTO candidate_booking_idempotency (user_id, idem_key, candidate_id, round_id, created_at) VALUES (?, ?, ?, ?, ?)', [
        actorUserId,
        opts.idempotencyKey,
        candidateId,
        roundId,
        now,
      ]);
    }
    audit.log(
      {
        actorId: actorUserId,
        action: 'ROUND_BOOKED',
        entityType: 'InterviewRound',
        entityId: roundId,
        candidateId,
        summary: `Round ${roundNumber} booked for ${c.full_name} with ${slot.interviewer_name}`,
        details: { slotId, roundNumber, interviewerId: slot.interviewer_id, start: slot.start_at },
      },
      opts.req,
    );
    storage.recomputePurgeAfter(candidateId);
    recomputeCandidateState(candidateId, { req: opts.req, actorId: actorUserId });
    const r = getRoundJoin(roundId)!;
    events.emit(
      'round.booked',
      {
        round_id: roundId,
        round_number: roundNumber,
        candidate: candidateRef(c),
        slot: slotRef(r),
        actor: actorRef(actorUserId),
        candidate_on_campus: wasOnCampus,
      },
      { actorUserId },
    );
    return { round: roundView(r), replayed: false };
  });
}

// ───────── reschedule (T3.4) ─────────

export function rescheduleRound(roundId: string, newSlotId: string, actorUserId: string, opts: { req?: Request; reason?: string | null } = {}): RoundView {
  return db.transaction(() => {
    const old = getRoundJoin(roundId);
    if (!old) throw ApiError.notFound('ROUND_NOT_FOUND', null, 'Round not found.');
    if (old.status !== 'SCHEDULED') throw ApiError.conflict('ROUND_NOT_MODIFIABLE', { status: old.status }, `A ${old.status} round cannot be changed.`);
    if (old.slot_id === newSlotId) throw ApiError.conflict('SAME_SLOT', null, 'Pick a different slot.');
    const c = requireCandidate(old.candidate_id);
    const slot = checkSlotBookable(loadSlot(newSlotId), newSlotId);
    const ctx = loadContext(c.id);
    throwProblem(candidateProblem(c, ctx));
    throwProblem(slotProblem(ctx, slot, { id: old.id, round_number: old.round_number }));
    const wasOnCampus = onCampus(c.id);

    reserveSlot(newSlotId, roundId, actorUserId); // new first: if it fails nothing changes (R3)
    const oldSlot = getSlotRow(old.slot_id);
    if (oldSlot?.status === 'BOOKED') releaseSlot(old.slot_id, roundId, actorUserId); // R4: freed even if its start has passed
    const now = clock.nowIso();
    db.run(
      `UPDATE interview_rounds SET slot_id = ?, reschedule_count = reschedule_count + 1, calendar_sequence = calendar_sequence + 1,
              version = version + 1, updated_at = ? WHERE id = ? AND status = 'SCHEDULED'`,
      [newSlotId, now, roundId],
    );
    const reason = opts.reason?.trim() || null;
    audit.log(
      {
        actorId: actorUserId,
        action: 'ROUND_RESCHEDULED',
        entityType: 'InterviewRound',
        entityId: roundId,
        candidateId: c.id,
        summary: `Round ${old.round_number} of ${c.full_name} rescheduled`,
        details: { oldSlotId: old.slot_id, newSlotId, reason, roundNumber: old.round_number, interviewerChanged: old.interviewer_id !== slot.interviewer_id },
      },
      opts.req,
    );
    storage.recomputePurgeAfter(c.id);
    recomputeCandidateState(c.id, { req: opts.req, actorId: actorUserId });
    const r = getRoundJoin(roundId)!;
    events.emit(
      'round.rescheduled',
      {
        round_id: roundId,
        round_number: old.round_number,
        candidate: candidateRef(c),
        old_slot: slotRef(old),
        new_slot: slotRef(r),
        reason,
        actor: actorRef(actorUserId),
        candidate_on_campus: wasOnCampus,
        ...(old.interviewer_id !== r.interviewer_id
          ? { old_interviewer: { id: old.interviewer_id, name: old.interviewer_name, email: old.interviewer_email } }
          : {}),
      },
      { actorUserId },
    );
    return roundView(r);
  });
}

// ───────── cancel (T3.5) ─────────

export interface CancelOptions {
  req?: Request;
  /** HR_CANCELLED (default) or SLOT_CASCADE (M2 T2.4). */
  code?: Extract<RoundCancelCode, 'HR_CANCELLED' | 'SLOT_CASCADE'>;
  /** Leave the slot as it is (M2 cascade sets it to CANCELLED itself). Default: true for SLOT_CASCADE. */
  keepSlot?: boolean;
}

export function cancelRound(roundId: string, reason: string, actorUserId: string, opts: CancelOptions = {}): RoundView {
  const code = opts.code ?? 'HR_CANCELLED';
  const keepSlot = opts.keepSlot ?? code === 'SLOT_CASCADE';
  return db.transaction(() => {
    const r = getRoundJoin(roundId);
    if (!r) throw ApiError.notFound('ROUND_NOT_FOUND', null, 'Round not found.');
    if (r.status !== 'SCHEDULED') throw ApiError.conflict('ROUND_NOT_MODIFIABLE', { status: r.status }, `A ${r.status} round cannot be changed.`);
    const c = requireCandidate(r.candidate_id);
    const before = getCandidateStateView(c.id);
    const now = clock.nowIso();
    const res = db.run(
      `UPDATE interview_rounds SET status = 'CANCELLED', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, cancel_reason_code = ?,
              calendar_sequence = calendar_sequence + 1, version = version + 1, updated_at = ?
        WHERE id = ? AND status = 'SCHEDULED'`,
      [now, actorUserId, reason, code, now, roundId],
    );
    if (res.changes !== 1) throw ApiError.conflict('ROUND_NOT_MODIFIABLE');
    if (!keepSlot && r.slot_status === 'BOOKED') releaseSlot(r.slot_id, roundId, actorUserId); // X1: a cancelled slot stays cancelled
    audit.log(
      {
        actorId: actorUserId,
        action: 'ROUND_CANCELLED',
        entityType: 'InterviewRound',
        entityId: roundId,
        candidateId: c.id,
        summary: `Round ${r.round_number} of ${c.full_name} cancelled`,
        details: { slotId: r.slot_id, reason, triggeredBy: code === 'SLOT_CASCADE' ? 'SLOT_CASCADE' : 'HR', roundNumber: r.round_number },
      },
      opts.req,
    );
    storage.recomputePurgeAfter(c.id);
    const after = recomputeCandidateState(c.id, { req: opts.req, actorId: actorUserId });
    // B9: a checked-in candidate left with no SCHEDULED rounds becomes INTERVIEW_COMPLETE now (the overstay clock starts).
    if (before.onCampus && !before.complete && after.complete) {
      audit.log(
        {
          actorId: actorUserId,
          action: 'CANDIDATE_MARKED_COMPLETE_BY_CANCEL',
          entityType: 'Candidate',
          entityId: c.id,
          candidateId: c.id,
          details: { roundId, completedAt: after.interviewCompletedAt },
        },
        opts.req,
      );
    }
    events.emit(
      'round.cancelled',
      {
        round_id: roundId,
        round_number: r.round_number,
        candidate: candidateRef(c),
        slot: slotRef(r),
        reason,
        cancel_reason_code: code,
        actor: actorRef(actorUserId),
        candidate_on_campus: before.onCampus,
      },
      { actorUserId },
    );
    return roundViewAfter(roundId);
  });
}

function roundViewAfter(roundId: string): RoundView {
  return roundView(getRoundJoin(roundId) as RoundJoinRow);
}

// ───────── bookable slots (GET /api/slots/bookable) ─────────

export interface BookableQuery {
  from?: string;
  to?: string;
  interviewerId?: string;
  candidateId?: string;
  /** Reschedule mode: apply the order rules relative to this round. */
  roundId?: string;
}

export function listBookable(q: BookableQuery) {
  const now = clock.nowIso();
  const from = q.from && q.from > now ? q.from : now;
  const to = q.to ?? new Date(clock.now().getTime() + 30 * 86_400_000).toISOString();
  const params: Record<string, string> = { from, to };
  let extra = '';
  if (q.interviewerId) (extra += ' AND s.interviewer_id = :iid'), (params.iid = q.interviewerId);
  const rows = db.all<{ id: string; interviewer_id: string; name: string; start_at: string; end_at: string }>(
    `SELECT s.id, s.interviewer_id, u.name, s.start_at, s.end_at
       FROM slots s JOIN users u ON u.id = s.interviewer_id
      WHERE s.status = 'FREE' AND s.start_at > :from AND s.start_at < :to AND u.active = 1 AND u.role = 'INTERVIEWER' ${extra}
      ORDER BY s.start_at, u.name LIMIT 500`,
    params,
  );
  let filtered = rows;
  if (q.candidateId) {
    requireCandidate(q.candidateId);
    const ctx = loadContext(q.candidateId);
    let moving: { id: string; round_number: number } | undefined;
    if (q.roundId) {
      const r = getRoundJoin(q.roundId);
      if (!r || r.candidate_id !== q.candidateId) throw ApiError.notFound('ROUND_NOT_FOUND');
      moving = { id: r.id, round_number: r.round_number };
    }
    filtered = rows.filter((s) => !slotProblem(ctx, s, moving));
  }
  return filtered.map((s) => ({ slotId: s.id, interviewer: { id: s.interviewer_id, name: s.name }, start: s.start_at, end: s.end_at }));
}
