// Server side of the derived candidate state (T0.4). Rules: shared/candidateState.ts (pure).
//
// EVERY write path that touches an interview round, verification or campus visit must call
//   recomputeCandidateState(candidateId, { req })
// inside the same db.transaction() (M3 book/reschedule/cancel, M4 complete/no-show/correct,
// M5 approve/reject/check-out). It caches state / interview_completed_at / completion_reason on the
// candidate, and on a completion transition writes CANDIDATE_INTERVIEW_COMPLETED (or _REOPENED) to the
// audit log and emits candidate.interview_completed (or .interview_reopened).
//
// Read side: getCandidateStateView(candidateId) → live view incl. on-campus + overstay (no caching).

import type { Request } from 'express';
import {
  deriveCandidateState,
  type CandidateStateResult,
  type DeriveInput,
  type RoundInput,
  type VerificationInput,
  type VisitInput,
} from '../../../shared/candidateState';
import type { CandidateState, CompletionReason } from '../../../shared/enums';
import { audit } from './audit';
import { clock } from './clock';
import { db } from './db';
import { ApiError } from './errors';
import { events } from './events';
import { getSettings } from './settings';

export type CandidateStateView = CandidateStateResult;

interface CachedRow {
  id: string;
  full_name: string;
  state: CandidateState;
  interview_completed_at: string | null;
  completion_reason: CompletionReason | null;
}

/** Load the rows the pure function needs. */
export function loadStateInput(candidateId: string): Pick<DeriveInput, 'rounds' | 'verifications' | 'visits'> {
  const rounds = db.all<RoundInput>(
    `SELECT r.id, r.round_number AS roundNumber, r.status, r.result, r.completed_at AS completedAt,
            s.start_at AS slotStartAt, s.end_at AS slotEndAt
       FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
      WHERE r.candidate_id = ? ORDER BY r.round_number`,
    [candidateId],
  );
  const verifications = db.all<VerificationInput>(
    'SELECT id, decision, decided_at AS decidedAt FROM verifications WHERE candidate_id = ? ORDER BY decided_at',
    [candidateId],
  );
  const visits = db.all<VisitInput>(
    `SELECT id, checked_in_at AS checkedInAt, checked_out_at AS checkedOutAt, overstay_alert_sent_at AS overstayAlertSentAt
       FROM campus_visits WHERE candidate_id = ? ORDER BY checked_in_at`,
    [candidateId],
  );
  return { rounds, verifications, visits };
}

function loadCached(candidateId: string): CachedRow {
  const row = db.get<CachedRow>(
    'SELECT id, full_name, state, interview_completed_at, completion_reason FROM candidates WHERE id = ?',
    [candidateId],
  );
  if (!row) throw ApiError.notFound('CANDIDATE_NOT_FOUND');
  return row;
}

/** Compute (without saving) the state the cache SHOULD hold, using the cached completion time as "previous". */
export function computeStateFor(candidateId: string, now: Date = clock.now()): CandidateStateResult {
  const cached = loadCached(candidateId);
  const s = getSettings();
  return deriveCandidateState({
    ...loadStateInput(candidateId),
    now,
    previous: { interviewCompletedAt: cached.interview_completed_at },
    timezone: s.campusTimezone,
    overstayThresholdMinutes: s.overstayThresholdMinutes,
  });
}

/**
 * Recompute and cache the derived state. Call inside your transaction after any round / verification /
 * visit change. `req` attributes the audit row's request id; `actorId` is recorded in details.
 */
export function recomputeCandidateState(
  candidateId: string,
  opts: { req?: Request; actorId?: string | null } = {},
): CandidateStateResult {
  return db.transaction(() => {
    const cached = loadCached(candidateId);
    const result = computeStateFor(candidateId);
    const now = clock.nowIso();
    db.run(
      `UPDATE candidates SET state = ?, interview_completed_at = ?, completion_reason = ?, state_computed_at = ? WHERE id = ?`,
      [result.state, result.interviewCompletedAt, result.completionReason, now, candidateId],
    );
    const triggeredBy = opts.actorId ?? opts.req?.user?.id ?? null;
    if (!cached.interview_completed_at && result.interviewCompletedAt) {
      const lastRound = db.get<{ id: string }>(
        `SELECT id FROM interview_rounds WHERE candidate_id = ? AND status IN ('COMPLETED','NO_SHOW') ORDER BY completed_at DESC LIMIT 1`,
        [candidateId],
      );
      audit.log(
        {
          action: 'CANDIDATE_INTERVIEW_COMPLETED',
          actorType: 'SYSTEM',
          entityType: 'Candidate',
          entityId: candidateId,
          candidateId,
          summary: `${cached.full_name}: interview complete`,
          details: { rule: result.completionReason, completedAt: result.interviewCompletedAt, triggeredBy },
          requestId: opts.req?.requestId ?? null,
        },
      );
      events.emit(
        'candidate.interview_completed',
        {
          candidate_id: candidateId,
          completed_at: result.interviewCompletedAt,
          completion_reason: result.completionReason!,
          last_round_id: lastRound?.id ?? null,
        },
        { actorUserId: triggeredBy },
      );
    } else if (cached.interview_completed_at && !result.interviewCompletedAt) {
      audit.log({
        action: 'CANDIDATE_INTERVIEW_REOPENED',
        actorType: 'SYSTEM',
        entityType: 'Candidate',
        entityId: candidateId,
        candidateId,
        summary: `${cached.full_name}: interview reopened`,
        details: { previousCompletedAt: cached.interview_completed_at, triggeredBy },
        requestId: opts.req?.requestId ?? null,
      });
      events.emit(
        'candidate.interview_reopened',
        { candidate_id: candidateId, at: now, previous_completed_at: cached.interview_completed_at },
        { actorUserId: triggeredBy },
      );
    }
    return result;
  });
}

/** Live state view for API responses (spec 00 §4.6): state, on-campus, overstay, round counts. */
export function getCandidateStateView(candidateId: string, now: Date = clock.now()): CandidateStateView {
  return computeStateFor(candidateId, now);
}

/** Views for many candidates at once (dashboards, lists). */
export function getCandidateStateViews(candidateIds: string[], now: Date = clock.now()): Map<string, CandidateStateView> {
  const out = new Map<string, CandidateStateView>();
  for (const id of candidateIds) out.set(id, computeStateFor(id, now));
  return out;
}

/** Consistency check (spec 00 A6): does the cached state equal the pure function's output? */
export function checkStateConsistency(candidateId: string): { consistent: boolean; cached: CandidateState; computed: CandidateState } {
  const cached = loadCached(candidateId);
  const computed = computeStateFor(candidateId);
  return {
    consistent: cached.state === computed.state && cached.interview_completed_at === computed.interviewCompletedAt,
    cached: cached.state,
    computed: computed.state,
  };
}
