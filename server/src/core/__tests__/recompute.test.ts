import { describe, expect, it } from 'vitest';
import { audit, checkStateConsistency, clock, db, events, fixtures, getCandidateStateView, type DomainEvent } from '..';
import { setupTestDb } from '../testing';

setupTestDb();

function world() {
  const hr = fixtures.createUser({ role: 'HR' });
  const iv = fixtures.createUser({ role: 'INTERVIEWER' });
  const guard = fixtures.createUser({ role: 'SECURITY' });
  const c = fixtures.createCandidate({ createdBy: hr.id, withFiles: false });
  const base = clock.now().getTime();
  const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: new Date(base + 60 * 60_000) });
  const s2 = fixtures.createSlot({ interviewerId: iv.id, startAt: new Date(base + 120 * 60_000) });
  return { hr, iv, guard, c, s1, s2 };
}

const state = (id: string) => db.get<{ state: string; interview_completed_at: string | null }>('SELECT state, interview_completed_at FROM candidates WHERE id = ?', [id])!;

describe('recomputeCandidateState (V1 happy path)', () => {
  it('walks SCHEDULED → CHECKED_IN → INTERVIEW_COMPLETE → CHECKED_OUT with one completion audit + event', async () => {
    const received: DomainEvent[] = [];
    events.on('*', (e) => void received.push(e));
    const { hr, iv, guard, c, s1, s2 } = world();
    const r1 = fixtures.bookRound({ candidateId: c.id, slotId: s1.id, bookedBy: hr.id });
    const r2 = fixtures.bookRound({ candidateId: c.id, slotId: s2.id, bookedBy: hr.id });
    expect(state(c.id).state).toBe('SCHEDULED');
    const { visitId } = fixtures.recordVerification({ candidateId: c.id, guardId: guard.id, decision: 'APPROVED', withFiles: false });
    expect(state(c.id).state).toBe('CHECKED_IN');
    fixtures.completeRound({ roundId: r1.id, by: iv.id, result: 'PASS' });
    expect(state(c.id).interview_completed_at).toBeNull();
    clock.set(clock.now().getTime() + 1000);
    fixtures.completeRound({ roundId: r2.id, by: iv.id, result: 'PASS' });
    const completedAt = state(c.id).interview_completed_at;
    expect(state(c.id).state).toBe('INTERVIEW_COMPLETE');
    expect(completedAt).toBe(clock.nowIso());

    clock.advanceMinutes(14);
    expect(getCandidateStateView(c.id).overstay).toBe(false);
    clock.advanceMinutes(1);
    expect(getCandidateStateView(c.id)).toMatchObject({ overstay: true, minutesSinceCompletion: 15, onCampus: true });

    fixtures.checkOutVisit({ visitId: visitId!, by: guard.id });
    expect(state(c.id).state).toBe('CHECKED_OUT');
    expect(state(c.id).interview_completed_at).toBe(completedAt); // sticky
    expect(audit.find({ action: 'CANDIDATE_INTERVIEW_COMPLETED', candidateId: c.id })).toHaveLength(1);
    expect(checkStateConsistency(c.id).consistent).toBe(true);

    await events.flush();
    const completedEvents = received.filter((e) => e.type === 'candidate.interview_completed');
    expect(completedEvents).toHaveLength(1);
    expect(db.get<{ status: string }>('SELECT status FROM domain_events WHERE id = ?', [completedEvents[0].event_id])!.status).toBe('DISPATCHED');
  });

  it('booking a new round after completion reopens (audit + event)', () => {
    const { hr, iv, c, s1, s2 } = world();
    const r1 = fixtures.bookRound({ candidateId: c.id, slotId: s1.id, bookedBy: hr.id });
    fixtures.completeRound({ roundId: r1.id, by: iv.id, result: 'HOLD' });
    expect(state(c.id).interview_completed_at).not.toBeNull();
    fixtures.bookRound({ candidateId: c.id, slotId: s2.id, bookedBy: hr.id });
    expect(state(c.id)).toEqual({ state: 'SCHEDULED', interview_completed_at: null });
    expect(audit.find({ action: 'CANDIDATE_INTERVIEW_REOPENED' })).toHaveLength(1);
  });

  it('cancelling the last scheduled round of a checked-in candidate completes them at cancel time (spec 03 B9)', () => {
    const { hr, iv, guard, c, s1, s2 } = world();
    const r1 = fixtures.bookRound({ candidateId: c.id, slotId: s1.id, bookedBy: hr.id });
    const r2 = fixtures.bookRound({ candidateId: c.id, slotId: s2.id, bookedBy: hr.id });
    fixtures.recordVerification({ candidateId: c.id, guardId: guard.id, decision: 'APPROVED', withFiles: false });
    fixtures.completeRound({ roundId: r1.id, by: iv.id, result: 'PASS' });
    clock.set(clock.now().getTime() + 5 * 60_000);
    fixtures.cancelRound({ roundId: r2.id, by: hr.id });
    expect(state(c.id)).toEqual({ state: 'INTERVIEW_COMPLETE', interview_completed_at: clock.nowIso() });
  });

  it('rolls back the event outbox row with the transaction', async () => {
    const seen: string[] = [];
    events.on('candidate.interview_completed', (e) => void seen.push(e.event_id));
    const { hr, iv, c, s1 } = world();
    const r1 = fixtures.bookRound({ candidateId: c.id, slotId: s1.id, bookedBy: hr.id });
    expect(() =>
      db.transaction(() => {
        fixtures.completeRound({ roundId: r1.id, by: iv.id, result: 'PASS' });
        throw new Error('abort');
      }),
    ).toThrow();
    await events.flush();
    expect(seen).toHaveLength(0);
    expect(db.get(`SELECT 1 FROM domain_events WHERE type = 'candidate.interview_completed'`)).toBeUndefined();
  });
});
