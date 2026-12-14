// M2 slot reservation interface (spec 02 §4.3) — internal, NOT exposed over HTTP.
//
// All functions are SYNCHRONOUS and safe to call inside a caller's db.transaction() (they open a
// SAVEPOINT when nested), so an M3/M1 action and the slot change commit or roll back together.
//
//   import { reserveSlot, releaseSlot, cancelFutureFreeSlotsForInterviewer } from '../slots/service';
//   db.transaction(() => {
//     const slot = reserveSlot(slotId, roundId, req.user.id);   // throws 404 SLOT_NOT_FOUND / 409 SLOT_NOT_AVAILABLE
//     ...insert the round...
//   });
//
// Reschedule (M3): reserveSlot(newSlot) first, then releaseSlot(oldSlot), in one transaction.

import { ApiError, audit, clock, db } from '../../core';
import type { SlotStatus } from '../../core';

/** Raw DB row of `slots`. */
export interface Slot {
  id: string;
  interviewer_id: string;
  start_at: string;
  end_at: string;
  status: SlotStatus;
  notes: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  version: number;
}

export type SlotNotAvailableReason = 'NOT_FREE' | 'IN_PAST' | 'INTERVIEWER_INACTIVE';

export function getSlotRow(slotId: string): Slot | undefined {
  return db.get<Slot>('SELECT * FROM slots WHERE id = ?', [slotId]);
}

function slotNotFound(slotId: string): ApiError {
  return ApiError.notFound('SLOT_NOT_FOUND', { slotId }, 'Slot not found.');
}

function slotNotAvailable(slotId: string, reason: SlotNotAvailableReason): ApiError {
  const messages: Record<SlotNotAvailableReason, string> = {
    NOT_FREE: 'This slot was just taken — pick another.',
    IN_PAST: 'This slot has already started.',
    INTERVIEWER_INACTIVE: 'The interviewer for this slot is no longer active.',
  };
  return ApiError.conflict('SLOT_NOT_AVAILABLE', { slotId, reason }, messages[reason]);
}

/**
 * Atomic compare-and-set FREE → BOOKED (version + 1), only if the slot is FREE, starts in the future
 * and its interviewer is active. One conditional UPDATE — never read-then-write.
 * Throws 404 SLOT_NOT_FOUND or 409 SLOT_NOT_AVAILABLE (details.reason NOT_FREE | IN_PAST | INTERVIEWER_INACTIVE).
 * Audits SLOT_BOOKED. Returns the updated row.
 */
export function reserveSlot(slotId: string, roundId: string, actorUserId: string): Slot {
  return db.transaction(() => {
    const nowIso = clock.nowIso();
    const res = db.run(
      `UPDATE slots SET status = 'BOOKED', version = version + 1, updated_at = :now
        WHERE id = :id AND status = 'FREE' AND start_at > :now
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = slots.interviewer_id AND u.active = 1 AND u.role = 'INTERVIEWER')`,
      { id: slotId, now: nowIso },
    );
    if (res.changes !== 1) {
      const row = getSlotRow(slotId);
      if (!row) throw slotNotFound(slotId);
      if (row.status !== 'FREE') throw slotNotAvailable(slotId, 'NOT_FREE');
      if (row.start_at <= nowIso) throw slotNotAvailable(slotId, 'IN_PAST');
      throw slotNotAvailable(slotId, 'INTERVIEWER_INACTIVE');
    }
    const slot = getSlotRow(slotId)!;
    audit.log({
      actorId: actorUserId,
      action: 'SLOT_BOOKED',
      entityType: 'Slot',
      entityId: slotId,
      details: { roundId, interviewerId: slot.interviewer_id, start: slot.start_at, end: slot.end_at, version: slot.version },
    });
    return slot;
  });
}

/**
 * BOOKED → FREE (version + 1). Idempotent: an already FREE slot is returned unchanged (no audit row).
 * Throws 404 SLOT_NOT_FOUND or 409 SLOT_CANCELLED. Audits SLOT_RELEASED.
 */
export function releaseSlot(slotId: string, roundId: string, actorUserId: string): Slot {
  return db.transaction(() => {
    const nowIso = clock.nowIso();
    const res = db.run(`UPDATE slots SET status = 'FREE', version = version + 1, updated_at = ? WHERE id = ? AND status = 'BOOKED'`, [
      nowIso,
      slotId,
    ]);
    const slot = getSlotRow(slotId);
    if (!slot) throw slotNotFound(slotId);
    if (res.changes !== 1) {
      if (slot.status === 'FREE') return slot; // idempotent no-op
      throw ApiError.conflict('SLOT_CANCELLED', { slotId }, 'This slot is cancelled.');
    }
    audit.log({
      actorId: actorUserId,
      action: 'SLOT_RELEASED',
      entityType: 'Slot',
      entityId: slotId,
      details: { roundId, interviewerId: slot.interviewer_id, start: slot.start_at, end: slot.end_at, version: slot.version },
    });
    return slot;
  });
}

/**
 * Cancel all FUTURE FREE slots of an interviewer (M1 deactivation, README D5 / M1 BR-9).
 * BOOKED slots are untouched (M1 blocks deactivation while future rounds exist). Audits SLOT_CANCELLED per slot.
 * Returns the number of slots cancelled.
 */
export function cancelFutureFreeSlotsForInterviewer(interviewerId: string, actorUserId: string): number {
  return db.transaction(() => {
    const nowIso = clock.nowIso();
    const reason = 'Interviewer deactivated';
    const rows = db.all<Pick<Slot, 'id' | 'start_at' | 'end_at'>>(
      `SELECT id, start_at, end_at FROM slots WHERE interviewer_id = ? AND status = 'FREE' AND start_at > ? ORDER BY start_at`,
      [interviewerId, nowIso],
    );
    let count = 0;
    for (const r of rows) {
      const res = db.run(
        `UPDATE slots SET status = 'CANCELLED', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND status = 'FREE'`,
        [nowIso, actorUserId, reason, nowIso, r.id],
      );
      if (res.changes !== 1) continue;
      count++;
      audit.log({
        actorId: actorUserId,
        action: 'SLOT_CANCELLED',
        entityType: 'Slot',
        entityId: r.id,
        details: { reason, priorStatus: 'FREE', cascade: false, via: 'INTERVIEWER_DEACTIVATED', interviewerId, start: r.start_at, end: r.end_at },
      });
    }
    return count;
  });
}

// ───────── Cascade-cancel hook (T2.4) ─────────
// HR cancelling a BOOKED slot with cascade=true must cancel its SCHEDULED round through M3's
// cancelRound so that the audit, event and candidate state stay consistent (spec 03 §2).
// M3 registers its implementation at module registration time:
//
//   import { setRoundCascadeCanceller } from '../slots/service';
//   setRoundCascadeCanceller((roundId, reason, actorUserId) => cancelRound(roundId, reason, actorUserId, { code: 'SLOT_CASCADE', keepSlot: true }));
//
// The canceller runs INSIDE M2's transaction, AFTER M2 has already set the slot to CANCELLED, so it must
// leave the slot as it is (spec 03 X1) — do not call releaseSlot() (it would throw SLOT_CANCELLED).
// If it throws, the whole cascade (slot + round) rolls back.
// Until M3 registers one, M2 uses a built-in fallback (see cascade.ts).

export type RoundCascadeCanceller = (roundId: string, reason: string, actorUserId: string) => void;

let roundCascadeCanceller: RoundCascadeCanceller | null = null;

export function setRoundCascadeCanceller(fn: RoundCascadeCanceller | null): void {
  roundCascadeCanceller = fn;
}

export function getRoundCascadeCanceller(): RoundCascadeCanceller | null {
  return roundCascadeCanceller;
}
