// M3 scheduling: book / reschedule / cancel, slot status, events, edge cases (spec 03 AC 5–12, 14).
import { describe, expect, it } from 'vitest';
import { audit, clock, db, fixtures, storage } from '../../../core';
import { createTestApp, loginAs, setupTestDb, type LoggedIn } from '../../../core/testing';
import { getRoundCascadeCanceller } from '../../slots/service';
import { eventsOf, inHours, slotStatus } from './helpers';

setupTestDb();

async function setup() {
  createTestApp();
  const hr = await loginAs('HR');
  const iv = fixtures.createUser({ role: 'INTERVIEWER', name: 'Ivy Interviewer' });
  const cand = fixtures.createCandidate({ createdBy: hr.user.id, name: 'Meera Rao', email: 'meera@example.test' });
  return { hr, iv, cand };
}

const book = (hr: LoggedIn, candidateId: string, slotId: string, key?: string) => {
  const r = hr.agent.post(`/api/candidates/${candidateId}/rounds`);
  if (key) r.set('Idempotency-Key', key);
  return r.send({ slotId });
};

describe('booking (T3.3, T3.6)', () => {
  it('books round 1 into a FREE slot and emits exactly one round.booked (AC5)', async () => {
    const { hr, iv, cand } = await setup();
    const slot = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const res = await book(hr, cand.id, slot.id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ roundNumber: 1, status: 'SCHEDULED', slot: { id: slot.id }, interviewer: { id: iv.id, name: 'Ivy Interviewer' } });
    expect(slotStatus(slot.id)).toBe('BOOKED');
    const evts = eventsOf('round.booked');
    expect(evts).toHaveLength(1);
    expect(evts[0].actor_user_id).toBe(hr.user.id);
    expect(evts[0].payload).toMatchObject({
      round_id: res.body.id,
      round_number: 1,
      candidate: { candidate_id: cand.id, name: 'Meera Rao', email: 'meera@example.test' },
      slot: { slot_id: slot.id, interviewer_user_id: iv.id, interviewer_name: 'Ivy Interviewer', start_at: slot.start_at, end_at: slot.end_at },
      candidate_on_campus: false,
      actor: { id: hr.user.id, role: 'HR' },
    });
    expect(db.get<{ state: string }>('SELECT state FROM candidates WHERE id = ?', [cand.id])!.state).toBe('SCHEDULED');
    expect(audit.find({ action: 'ROUND_BOOKED', entityId: res.body.id })[0].details).toMatchObject({ slotId: slot.id, roundNumber: 1 });
  });

  it('numbers rounds and enforces order and overlap (AC6, AC8)', async () => {
    const { hr, iv, cand } = await setup();
    const iv2 = fixtures.createUser({ role: 'INTERVIEWER' });
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24), durationMinutes: 60 });
    const s2 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(26) });
    const overlapping = fixtures.createSlot({ interviewerId: iv2.id, startAt: inHours(24.5) });
    const before = fixtures.createSlot({ interviewerId: iv2.id, startAt: inHours(20) });
    expect((await book(hr, cand.id, s1.id)).body.roundNumber).toBe(1);
    const conflict = await book(hr, cand.id, overlapping.id);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('CANDIDATE_TIME_CONFLICT');
    const order = await book(hr, cand.id, before.id);
    expect(order.status).toBe(409);
    expect(order.body.error.code).toBe('ROUND_ORDER_CONFLICT');
    expect((await book(hr, cand.id, s2.id)).body.roundNumber).toBe(2);
    expect(slotStatus(overlapping.id)).toBe('FREE');
    expect(slotStatus(before.id)).toBe('FREE');
  });

  it('only one of two concurrent bookings of a slot succeeds (AC7)', async () => {
    const { hr, iv, cand } = await setup();
    const other = fixtures.createCandidate({ createdBy: hr.user.id });
    const hr2 = await loginAs('HR');
    const slot = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const [a, b] = await Promise.all([book(hr, cand.id, slot.id), book(hr2, other.id, slot.id)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a, b].find((r) => r.status === 409)!.body.error.code).toBe('SLOT_NOT_AVAILABLE');
    expect(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM interview_rounds WHERE slot_id = ? AND status <> 'CANCELLED'`, [slot.id])!.n).toBe(1);
  });

  it('replays an Idempotency-Key instead of booking twice', async () => {
    const { hr, iv, cand } = await setup();
    const slot = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const a = await book(hr, cand.id, slot.id, 'key-123456');
    const b = await book(hr, cand.id, slot.id, 'key-123456');
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.id).toBe(a.body.id);
    expect(eventsOf('round.booked')).toHaveLength(1);
  });

  it('rejects past, taken, inactive-interviewer and unknown slots', async () => {
    const { hr, iv, cand } = await setup();
    const past = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(-2) });
    expect((await book(hr, cand.id, past.id)).body.error.code).toBe('SLOT_IN_PAST');
    const off = fixtures.createUser({ role: 'INTERVIEWER', active: false });
    const offSlot = fixtures.createSlot({ interviewerId: off.id, startAt: inHours(30) });
    expect((await book(hr, cand.id, offSlot.id)).body.error.code).toBe('INTERVIEWER_INACTIVE');
    const cancelled = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(40) });
    fixtures.cancelSlot(cancelled.id, iv.id);
    expect((await book(hr, cand.id, cancelled.id)).body.error.code).toBe('SLOT_NOT_AVAILABLE');
    expect((await book(hr, cand.id, '00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('blocks FAIL candidates and candidates with purged files (AC14)', async () => {
    const { hr, iv, cand } = await setup();
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(-3) });
    const r1 = fixtures.bookRound({ candidateId: cand.id, slotId: s1.id, bookedBy: hr.user.id });
    fixtures.completeRound({ roundId: r1.id, by: iv.id, result: 'FAIL' });
    const s2 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    expect((await book(hr, cand.id, s2.id)).body.error.code).toBe('CANDIDATE_REJECTED');

    const other = fixtures.createCandidate({ createdBy: hr.user.id });
    storage.delete(other.registered_photo_file_id!, 'RETENTION');
    storage.delete(other.id_document_file_id!, 'RETENTION');
    const res = await book(hr, other.id, s2.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CANDIDATE_FILES_MISSING');
    expect(slotStatus(s2.id)).toBe('FREE');
  });

  it('allows rebooking after a gate rejection only on a later day (OQ-12)', async () => {
    clock.set('2027-01-10T04:00:00.000Z'); // 09:30 IST
    const { hr, iv, cand } = await setup();
    const today = fixtures.createSlot({ interviewerId: iv.id, startAt: '2027-01-10T05:00:00.000Z' });
    fixtures.bookRound({ candidateId: cand.id, slotId: today.id, bookedBy: hr.user.id });
    fixtures.recordVerification({ candidateId: cand.id, guardId: fixtures.createUser({ role: 'SECURITY' }).id, decision: 'REJECTED' });
    const r = db.get<{ id: string }>('SELECT id FROM interview_rounds WHERE candidate_id = ?', [cand.id])!;
    fixtures.cancelRound({ roundId: r.id, by: hr.user.id });
    const sameDay = fixtures.createSlot({ interviewerId: iv.id, startAt: '2027-01-10T09:00:00.000Z' });
    expect((await book(hr, cand.id, sameDay.id)).body.error.code).toBe('CANDIDATE_REJECTED_AT_GATE');
    const tomorrow = fixtures.createSlot({ interviewerId: iv.id, startAt: '2027-01-11T05:00:00.000Z' });
    expect((await book(hr, cand.id, tomorrow.id)).status).toBe(201);
  });
});

describe('reschedule (T3.4)', () => {
  it('moves the round, frees the old slot, keeps id and number (AC9)', async () => {
    const { hr, iv, cand } = await setup();
    const iv2 = fixtures.createUser({ role: 'INTERVIEWER', name: 'New Interviewer' });
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const s2 = fixtures.createSlot({ interviewerId: iv2.id, startAt: inHours(48) });
    const round = (await book(hr, cand.id, s1.id)).body;
    const res = await hr.agent.post(`/api/rounds/${round.id}/reschedule`).send({ newSlotId: s2.id, reason: 'Interviewer travelling' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: round.id, roundNumber: 1, slot: { id: s2.id }, rescheduleCount: 1, interviewer: { id: iv2.id } });
    expect(slotStatus(s1.id)).toBe('FREE');
    expect(slotStatus(s2.id)).toBe('BOOKED');
    const evts = eventsOf('round.rescheduled');
    expect(evts).toHaveLength(1);
    expect(evts[0].payload).toMatchObject({
      round_id: round.id,
      old_slot: { slot_id: s1.id, interviewer_user_id: iv.id },
      new_slot: { slot_id: s2.id, interviewer_user_id: iv2.id },
      reason: 'Interviewer travelling',
      old_interviewer: { id: iv.id },
    });
    expect(audit.find({ action: 'ROUND_RESCHEDULED', entityId: round.id })[0].details).toMatchObject({ oldSlotId: s1.id, newSlotId: s2.id });
  });

  it('keeps the old slot BOOKED when the new one is taken, and rejects the same slot', async () => {
    const { hr, iv, cand } = await setup();
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const s2 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(48) });
    const round = (await book(hr, cand.id, s1.id)).body;
    const other = fixtures.createCandidate({ createdBy: hr.user.id });
    fixtures.bookRound({ candidateId: other.id, slotId: s2.id, bookedBy: hr.user.id });
    const res = await hr.agent.post(`/api/rounds/${round.id}/reschedule`).send({ newSlotId: s2.id });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SLOT_NOT_AVAILABLE');
    expect(slotStatus(s1.id)).toBe('BOOKED');
    const same = await hr.agent.post(`/api/rounds/${round.id}/reschedule`).send({ newSlotId: s1.id });
    expect(same.body.error.code).toBe('SAME_SLOT');
    expect(eventsOf('round.rescheduled')).toHaveLength(0);
  });

  it('keeps round order between neighbours', async () => {
    const { hr, iv, cand } = await setup();
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const s2 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(26) });
    const late = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(30) });
    const r1 = (await book(hr, cand.id, s1.id)).body;
    await book(hr, cand.id, s2.id);
    const res = await hr.agent.post(`/api/rounds/${r1.id}/reschedule`).send({ newSlotId: late.id });
    expect(res.body.error.code).toBe('ROUND_ORDER_CONFLICT');
    const bookable = await hr.agent.get('/api/slots/bookable').query({ candidateId: cand.id, roundId: r1.id });
    expect(bookable.body.map((s: { slotId: string }) => s.slotId)).not.toContain(late.id);
  });
});

describe('cancel (T3.5)', () => {
  it('cancels with a reason, frees the slot and emits round.cancelled (AC10)', async () => {
    const { hr, iv, cand } = await setup();
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const round = (await book(hr, cand.id, s1.id)).body;
    const noReason = await hr.agent.post(`/api/rounds/${round.id}/cancel`).send({});
    expect(noReason.status).toBe(400);
    const res = await hr.agent.post(`/api/rounds/${round.id}/cancel`).send({ reason: 'Candidate asked' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'CANCELLED', cancelReason: 'Candidate asked', cancelReasonCode: 'HR_CANCELLED' });
    expect(slotStatus(s1.id)).toBe('FREE');
    const evts = eventsOf('round.cancelled');
    expect(evts).toHaveLength(1);
    expect(evts[0].payload).toMatchObject({ round_id: round.id, reason: 'Candidate asked', slot: { slot_id: s1.id }, cancel_reason_code: 'HR_CANCELLED' });
    expect(db.get<{ state: string }>('SELECT state FROM candidates WHERE id = ?', [cand.id])!.state).toBe('UNSCHEDULED');
    // the number is reusable after cancelling the highest round
    const s2 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(30) });
    expect((await book(hr, cand.id, s2.id)).body.roundNumber).toBe(1);
  });

  it('refuses to change COMPLETED, NO_SHOW or CANCELLED rounds (AC11)', async () => {
    const { hr, iv, cand } = await setup();
    const free = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(48) });
    const mk = (h: number) => fixtures.bookRound({ candidateId: cand.id, slotId: fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(h) }).id, bookedBy: hr.user.id });
    const done = mk(-10);
    fixtures.completeRound({ roundId: done.id, by: iv.id, result: 'PASS' });
    const ns = mk(-8);
    fixtures.completeRound({ roundId: ns.id, by: iv.id, status: 'NO_SHOW' });
    const cancelled = mk(-6);
    fixtures.cancelRound({ roundId: cancelled.id, by: hr.user.id });
    for (const r of [done, ns, cancelled]) {
      const c = await hr.agent.post(`/api/rounds/${r.id}/cancel`).send({ reason: 'whatever' });
      expect(c.body.error.code).toBe('ROUND_NOT_MODIFIABLE');
      const m = await hr.agent.post(`/api/rounds/${r.id}/reschedule`).send({ newSlotId: free.id });
      expect(m.body.error.code).toBe('ROUND_NOT_MODIFIABLE');
    }
    expect(slotStatus(free.id)).toBe('FREE');
  });

  it('completes a checked-in candidate whose last scheduled round is cancelled (AC12, B9)', async () => {
    clock.set('2027-02-01T03:30:00.000Z');
    const { hr, iv, cand } = await setup();
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: '2027-02-01T04:00:00.000Z' });
    const s2 = fixtures.createSlot({ interviewerId: iv.id, startAt: '2027-02-01T08:00:00.000Z' });
    const r1 = fixtures.bookRound({ candidateId: cand.id, slotId: s1.id, bookedBy: hr.user.id });
    const r2 = fixtures.bookRound({ candidateId: cand.id, slotId: s2.id, bookedBy: hr.user.id });
    fixtures.recordVerification({ candidateId: cand.id, guardId: fixtures.createUser({ role: 'SECURITY' }).id, decision: 'APPROVED' });
    clock.set('2027-02-01T05:00:00.000Z');
    fixtures.completeRound({ roundId: r1.id, by: iv.id, result: 'PASS' });
    clock.set('2027-02-01T06:00:00.000Z');
    const hrNow = await loginAs(hr.user); // idle timeout passed
    const res = await hrNow.agent.post(`/api/rounds/${r2.id}/cancel`).send({ reason: 'Interviewer unwell' });
    expect(res.status).toBe(200);
    const c = db.get<{ state: string; interview_completed_at: string }>('SELECT state, interview_completed_at FROM candidates WHERE id = ?', [cand.id])!;
    expect(c.state).toBe('INTERVIEW_COMPLETE');
    expect(c.interview_completed_at).toBe('2027-02-01T06:00:00.000Z');
    expect(eventsOf('round.cancelled')[0].payload.candidate_on_campus).toBe(true);
    expect(eventsOf('candidate.interview_completed')).toHaveLength(1);
    expect(audit.find({ action: 'CANDIDATE_MARKED_COMPLETE_BY_CANCEL', entityId: cand.id })).toHaveLength(1);
  });

  it('serves as M2’s cascade canceller without freeing the slot', async () => {
    const { hr, iv, cand } = await setup();
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const round = (await book(hr, cand.id, s1.id)).body;
    const hook = getRoundCascadeCanceller();
    expect(hook).toBeTruthy();
    db.transaction(() => hook!(round.id, 'Interviewer on leave', hr.user.id));
    const r = db.get<{ status: string; cancel_reason_code: string }>('SELECT status, cancel_reason_code FROM interview_rounds WHERE id = ?', [round.id])!;
    expect(r).toEqual({ status: 'CANCELLED', cancel_reason_code: 'SLOT_CASCADE' });
    expect(slotStatus(s1.id)).toBe('BOOKED'); // M2 sets it CANCELLED itself
    expect(eventsOf('round.cancelled')[0].payload.cancel_reason_code).toBe('SLOT_CASCADE');
    expect(audit.find({ action: 'ROUND_CANCELLED', entityId: round.id })[0].details).toMatchObject({ triggeredBy: 'SLOT_CASCADE' });
  });
});

describe('GET /api/slots/bookable', () => {
  it('lists FREE future slots of active interviewers, filtered for the candidate', async () => {
    const { hr, iv, cand } = await setup();
    const off = fixtures.createUser({ role: 'INTERVIEWER', active: false });
    const good = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const later = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(30) });
    fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(-1) });
    fixtures.createSlot({ interviewerId: off.id, startAt: inHours(25) });
    const taken = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(28) });
    const other = fixtures.createCandidate({ createdBy: hr.user.id });
    fixtures.bookRound({ candidateId: other.id, slotId: taken.id, bookedBy: hr.user.id });

    const res = await hr.agent.get('/api/slots/bookable');
    expect(res.status).toBe(200);
    expect(res.body.map((s: { slotId: string }) => s.slotId)).toEqual([good.id, later.id]);
    expect(res.body[0]).toEqual({ slotId: good.id, interviewer: { id: iv.id, name: 'Ivy Interviewer' }, start: good.start_at, end: good.end_at });

    await book(hr, cand.id, later.id);
    const forCand = await hr.agent.get('/api/slots/bookable').query({ candidateId: cand.id });
    expect(forCand.body.map((s: { slotId: string }) => s.slotId)).toEqual([]); // `good` is before round 1 ends
    const byIv = await hr.agent.get('/api/slots/bookable').query({ interviewerId: off.id });
    expect(byIv.body).toEqual([]);
  });
});
