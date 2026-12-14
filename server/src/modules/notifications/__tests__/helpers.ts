// Shared builders for M6 tests: real rows via core fixtures + event payloads shaped like M3/M5 emit them.
import type { CandidateRef, SlotRef } from '../../../core';
import { db, events, fixtures } from '../../../core';
import type { CandidateRow, SlotRow, UserRow } from '../../../core';

export interface Scenario {
  hr: UserRow;
  interviewer: UserRow;
  candidate: CandidateRow;
  candidateEmail: string;
  slot: SlotRow;
  roundId: string;
}

export function slotRef(slot: SlotRow, interviewer: UserRow): SlotRef {
  return {
    slot_id: slot.id,
    interviewer_user_id: interviewer.id,
    interviewer_name: interviewer.name,
    interviewer_email: interviewer.email,
    start_at: slot.start_at,
    end_at: slot.end_at,
  };
}

export function candRef(c: CandidateRow, email: string): CandidateRef {
  return { candidate_id: c.id, name: c.full_name, email, position: c.position };
}

/** HR + interviewer + candidate booked into a slot starting at `startAt`. */
export function bookedScenario(startAt = '2026-12-15T05:00:00.000Z', opts: { withFiles?: boolean } = {}): Scenario {
  const hr = fixtures.createUser({ role: 'HR', name: 'Hema HR' });
  const interviewer = fixtures.createUser({ role: 'INTERVIEWER', name: 'Ivan Interviewer' });
  const candidateEmail = `asha.${Math.random().toString(36).slice(2, 8)}@example.test`;
  const candidate = fixtures.createCandidate({ createdBy: hr.id, name: 'Asha Candidate', email: candidateEmail, position: 'Backend Engineer', withFiles: opts.withFiles });
  const slot = fixtures.createSlot({ interviewerId: interviewer.id, startAt, durationMinutes: 45 });
  const round = fixtures.bookRound({ candidateId: candidate.id, slotId: slot.id, bookedBy: hr.id });
  return { hr, interviewer, candidate, candidateEmail, slot, roundId: round.id };
}

export function emitBooked(s: Scenario, roundNumber = 1) {
  return events.emit('round.booked', {
    round_id: s.roundId,
    round_number: roundNumber,
    candidate: candRef(s.candidate, s.candidateEmail),
    slot: slotRef(s.slot, s.interviewer),
  });
}

export function notificationRows() {
  return db.all<{ id: string; template_key: string; status: string; attempts: number; next_attempt_at: string | null; event_id: string | null; dedupe_key: string; last_error: string | null }>(
    'SELECT * FROM notifications ORDER BY created_at, rowid',
  );
}

export function setSetting(column: string, value: string | number | null): void {
  db.run(`UPDATE settings SET ${column} = ? WHERE id = 1`, [value]);
}
