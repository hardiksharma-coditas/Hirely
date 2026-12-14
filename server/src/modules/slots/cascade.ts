// Cascade-cancel of the SCHEDULED round on a BOOKED slot (spec 02 §6.3, T2.4).
// Prefers M3's registered canceller (service.setRoundCascadeCanceller). Fallback: cancel the round
// here with the same effects M3 would produce (round CANCELLED with code SLOT_CASCADE, ROUND_CANCELLED
// audit, recomputeCandidateState, `round.cancelled` event). Runs inside the caller's transaction.

import { ApiError, audit, clock, db, decryptField, events, recomputeCandidateState } from '../../core';
import type { Role } from '../../core';
import { getRoundCascadeCanceller } from './service';

interface RoundJoin {
  id: string;
  round_number: number;
  status: string;
  candidate_id: string;
  full_name: string;
  email_enc: string;
  position: string;
  candidate_state: string;
  slot_id: string;
  start_at: string;
  end_at: string;
  interviewer_id: string;
  interviewer_name: string;
  interviewer_email: string;
}

/** Find the live (SCHEDULED) round on a slot, or undefined. */
export function scheduledRoundForSlot(slotId: string): { id: string } | undefined {
  return db.get<{ id: string }>(`SELECT id FROM interview_rounds WHERE slot_id = ? AND status = 'SCHEDULED'`, [slotId]);
}

export function cascadeCancelRound(roundId: string, reason: string, actorUserId: string): void {
  const hook = getRoundCascadeCanceller();
  if (hook) {
    hook(roundId, reason, actorUserId);
    return;
  }
  fallbackCancelRound(roundId, reason, actorUserId);
}

function fallbackCancelRound(roundId: string, reason: string, actorUserId: string): void {
  const r = db.get<RoundJoin>(
    `SELECT r.id, r.round_number, r.status, r.candidate_id, c.full_name, c.email_enc, c.position, c.state AS candidate_state,
            s.id AS slot_id, s.start_at, s.end_at, s.interviewer_id, u.name AS interviewer_name, u.email AS interviewer_email
       FROM interview_rounds r
       JOIN candidates c ON c.id = r.candidate_id
       JOIN slots s ON s.id = r.slot_id
       JOIN users u ON u.id = s.interviewer_id
      WHERE r.id = ?`,
    [roundId],
  );
  if (!r) throw ApiError.notFound('ROUND_NOT_FOUND');
  const now = clock.nowIso();
  const res = db.run(
    `UPDATE interview_rounds SET status = 'CANCELLED', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, cancel_reason_code = 'SLOT_CASCADE',
            calendar_sequence = calendar_sequence + 1, version = version + 1, updated_at = ?
      WHERE id = ? AND status = 'SCHEDULED'`,
    [now, actorUserId, reason, now, roundId],
  );
  if (res.changes !== 1) throw ApiError.conflict('ROUND_NOT_MODIFIABLE', { roundId }, 'The round can no longer be cancelled.');
  audit.log({
    actorId: actorUserId,
    action: 'ROUND_CANCELLED',
    entityType: 'InterviewRound',
    entityId: roundId,
    candidateId: r.candidate_id,
    details: { slotId: r.slot_id, reason, triggeredBy: 'SLOT_CASCADE', roundNumber: r.round_number },
  });
  recomputeCandidateState(r.candidate_id, { actorId: actorUserId });
  const actor = db.get<{ id: string; name: string; role: Role }>('SELECT id, name, role FROM users WHERE id = ?', [actorUserId]);
  events.emit(
    'round.cancelled',
    {
      round_id: roundId,
      round_number: r.round_number,
      candidate: { candidate_id: r.candidate_id, name: r.full_name, email: decryptField(r.email_enc), position: r.position },
      slot: {
        slot_id: r.slot_id,
        interviewer_user_id: r.interviewer_id,
        interviewer_name: r.interviewer_name,
        interviewer_email: r.interviewer_email,
        start_at: r.start_at,
        end_at: r.end_at,
      },
      reason,
      cancel_reason_code: 'SLOT_CASCADE',
      actor: actor ? { id: actor.id, name: actor.name, role: actor.role } : undefined,
      candidate_on_campus: r.candidate_state === 'CHECKED_IN' || r.candidate_state === 'INTERVIEW_COMPLETE',
    },
    { actorUserId },
  );
}
