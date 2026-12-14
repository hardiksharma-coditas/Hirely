import { beforeEach, describe, expect, it } from 'vitest';
import { audit, clock, db } from '../../../core';
import { createTestUser, fixtures, loginAs, setupTestDb } from '../../../core/testing';
import { setRoundCascadeCanceller } from '../service';

setupTestDb();

// 2026-12-14 08:30 IST. Tests create slots on 2026-12-15 (IST).
const NOW = '2026-12-14T03:00:00.000Z';
const D = '2026-12-15';
const t = (hhmm: string, day = D) => `${day}T${hhmm}:00+05:30`;

beforeEach(() => {
  clock.set(NOW);
  setRoundCascadeCanceller(null);
});

async function setup() {
  const iv = createTestUser('INTERVIEWER');
  const iv2 = createTestUser('INTERVIEWER');
  const ivA = await loginAs(iv);
  const hr = await loginAs('HR');
  return { iv, iv2, ivA: ivA.agent, hr: hr.agent, hrUser: hr.user };
}

describe('POST /api/slots (T2.1, T2.2)', () => {
  it('interviewer creates own FREE slot → 201 + audit; UTC stored', async () => {
    const { ivA, iv } = await setup();
    const res = await ivA.post('/api/slots').send({ start: t('10:00'), end: t('11:00'), notes: 'Room 2' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'FREE',
      version: 1,
      start: '2026-12-15T04:30:00.000Z',
      end: '2026-12-15T05:30:00.000Z',
      notes: 'Room 2',
      interviewer: { id: iv.id, active: true },
      campusTimezone: 'Asia/Kolkata',
      booking: null,
    });
    expect(audit.find({ action: 'SLOT_CREATED', entityId: res.body.id })).toHaveLength(1);
  });

  it('ownership: interviewer for another → 403; HR for any active interviewer → 201; HR must name one', async () => {
    const { ivA, hr, iv, iv2 } = await setup();
    expect((await ivA.post('/api/slots').send({ interviewerId: iv2.id, start: t('10:00'), end: t('11:00') })).status).toBe(403);
    expect((await ivA.post('/api/slots').send({ interviewerId: iv.id, start: t('10:00'), end: t('11:00') })).status).toBe(201);
    expect((await hr.post('/api/slots').send({ interviewerId: iv2.id, start: t('10:00'), end: t('11:00') })).status).toBe(201);
    expect((await hr.post('/api/slots').send({ start: t('12:00'), end: t('13:00') })).status).toBe(400);
  });

  it('INVALID_INTERVIEWER for inactive users and non-interviewers', async () => {
    const { hr } = await setup();
    const inactive = createTestUser('INTERVIEWER', { active: false });
    const sec = createTestUser('SECURITY');
    for (const id of [inactive.id, sec.id, '00000000-0000-4000-8000-000000000000']) {
      const res = await hr.post('/api/slots').send({ interviewerId: id, start: t('10:00'), end: t('11:00') });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('INVALID_INTERVIEWER');
    }
  });

  it('overlap rules: half-open, per interviewer, CANCELLED ignored', async () => {
    const { ivA, hr, iv2 } = await setup();
    const a = await ivA.post('/api/slots').send({ start: t('10:00'), end: t('11:00') });
    const over = await ivA.post('/api/slots').send({ start: t('10:30'), end: t('11:30') });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('SLOT_OVERLAP');
    expect(over.body.error.details.conflicts).toEqual([expect.objectContaining({ id: a.body.id, status: 'FREE' })]);
    expect((await ivA.post('/api/slots').send({ start: t('11:00'), end: t('12:00') })).status).toBe(201);
    expect((await hr.post('/api/slots').send({ interviewerId: iv2.id, start: t('10:30'), end: t('11:30') })).status).toBe(201);
    // cancel a, then the overlapping create succeeds
    await ivA.post(`/api/slots/${a.body.id}/cancel`).send({ version: 1, reason: 'sick' });
    expect((await ivA.post('/api/slots').send({ start: t('10:00'), end: t('10:45') })).status).toBe(201);
  });

  it('overlap with a BOOKED slot is also rejected', async () => {
    const { ivA, iv } = await setup();
    const s = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-15T04:30:00Z', durationMinutes: 60 });
    db.run(`UPDATE slots SET status = 'BOOKED' WHERE id = ?`, [s.id]);
    expect((await ivA.post('/api/slots').send({ start: t('10:30'), end: t('11:30') })).status).toBe(409);
  });

  it('time validation errors', async () => {
    const { ivA } = await setup();
    const cases: Array<[string, string, number, string]> = [
      [t('08:00', '2026-12-14'), t('08:30', '2026-12-14'), 422, 'SLOT_IN_PAST'],
      [t('11:00'), t('10:00'), 400, 'VALIDATION_ERROR'],
      [t('10:00'), t('10:10'), 400, 'VALIDATION_ERROR'],
      [t('09:00'), t('17:05'), 400, 'VALIDATION_ERROR'],
      [t('10:03'), t('11:03'), 400, 'VALIDATION_ERROR'],
      [t('23:30'), t('00:30', '2026-12-16'), 400, 'VALIDATION_ERROR'],
      [t('10:00', '2027-03-20'), t('11:00', '2027-03-20'), 400, 'VALIDATION_ERROR'],
      ['2026-12-15T10:00:00', '2026-12-15T11:00:00', 400, 'VALIDATION_ERROR'],
    ];
    for (const [start, end, status, code] of cases) {
      const res = await ivA.post('/api/slots').send({ start, end });
      expect([start, res.status, res.body.error?.code]).toEqual([start, status, code]);
    }
    // ending exactly at campus midnight is fine
    expect((await ivA.post('/api/slots').send({ start: t('23:00'), end: t('00:00', '2026-12-16') })).status).toBe(201);
  });

  it('20 parallel overlapping creates → exactly one 201', async () => {
    const { ivA } = await setup();
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => ivA.post('/api/slots').send({ start: t('10:00'), end: t(i % 2 ? '11:00' : '10:30') })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(19);
  });
});

describe('POST /api/slots/batch', () => {
  it('creates all items', async () => {
    const { ivA } = await setup();
    const res = await ivA.post('/api/slots/batch').send({
      slots: [
        { start: t('10:00'), end: t('11:00') },
        { start: t('11:00'), end: t('12:00') },
        { start: t('12:00'), end: t('13:00') },
      ],
    });
    expect(res.status).toBe(201);
    expect(res.body.items).toHaveLength(3);
    expect(audit.find({ action: 'SLOT_CREATED' })).toHaveLength(3);
  });

  it('internal overlap → 409 with per-index errors, nothing created', async () => {
    const { ivA } = await setup();
    const res = await ivA.post('/api/slots/batch').send({
      slots: [
        { start: t('10:00'), end: t('11:00') },
        { start: t('12:00'), end: t('13:00') },
        { start: t('10:30'), end: t('11:30') },
      ],
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details.errors).toEqual([expect.objectContaining({ index: 2, code: 'SLOT_OVERLAP' })]);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM slots')!.n).toBe(0);
  });

  it('overlap with existing + invalid item are reported by index', async () => {
    const { ivA } = await setup();
    await ivA.post('/api/slots').send({ start: t('10:00'), end: t('11:00') });
    const res = await ivA.post('/api/slots/batch').send({
      slots: [
        { start: t('10:30'), end: t('11:30') },
        { start: t('12:00'), end: t('12:05') },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details.errors.map((e: { index: number; code: string }) => [e.index, e.code])).toEqual([
      [0, 'SLOT_OVERLAP'],
      [1, 'VALIDATION_ERROR'],
    ]);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM slots')!.n).toBe(1);
  });

  it('rejects more than 50 items', async () => {
    const { ivA } = await setup();
    const slots = Array.from({ length: 51 }, () => ({ start: t('10:00'), end: t('11:00') }));
    expect((await ivA.post('/api/slots/batch').send({ slots })).status).toBe(400);
  });
});

describe('PATCH /api/slots/:id', () => {
  it('edits FREE slot with version; stale version → 409', async () => {
    const { ivA } = await setup();
    const s = (await ivA.post('/api/slots').send({ start: t('10:00'), end: t('11:00') })).body;
    const ok = await ivA.patch(`/api/slots/${s.id}`).send({ version: 1, start: t('10:15'), end: t('11:15'), notes: 'moved' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ version: 2, start: '2026-12-15T04:45:00.000Z', notes: 'moved' });
    const stale = await ivA.patch(`/api/slots/${s.id}`).send({ version: 1, notes: 'x' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expect(audit.find({ action: 'SLOT_UPDATED', entityId: s.id })).toHaveLength(1);
  });

  it('edit overlap excludes the slot itself but not others', async () => {
    const { ivA } = await setup();
    const a = (await ivA.post('/api/slots').send({ start: t('10:00'), end: t('11:00') })).body;
    await ivA.post('/api/slots').send({ start: t('11:00'), end: t('12:00') });
    expect((await ivA.patch(`/api/slots/${a.id}`).send({ version: 1, start: t('09:30'), end: t('10:30') })).status).toBe(200);
    const bad = await ivA.patch(`/api/slots/${a.id}`).send({ version: 2, end: t('11:30') });
    expect(bad.status).toBe(409);
    expect(bad.body.error.code).toBe('SLOT_OVERLAP');
  });

  it('BOOKED: time change → 409 SLOT_BOOKED for every role, notes allowed', async () => {
    const { ivA, hr, iv } = await setup();
    const s = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-15T04:30:00Z', durationMinutes: 60 });
    db.run(`UPDATE slots SET status = 'BOOKED', version = 2 WHERE id = ?`, [s.id]);
    for (const agent of [ivA, hr]) {
      const res = await agent.patch(`/api/slots/${s.id}`).send({ version: 2, start: t('10:30'), end: t('11:30') });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SLOT_BOOKED');
    }
    const notes = await ivA.patch(`/api/slots/${s.id}`).send({ version: 2, notes: 'Room 5' });
    expect(notes.status).toBe(200);
    expect(notes.body).toMatchObject({ status: 'BOOKED', notes: 'Room 5', version: 3 });
  });

  it('started slot → 422 SLOT_IN_PAST; cancelled → 409 SLOT_CANCELLED', async () => {
    const { ivA, iv } = await setup();
    const s = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-14T02:45:00Z', durationMinutes: 60 });
    const res = await ivA.patch(`/api/slots/${s.id}`).send({ version: 1, notes: 'x' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('SLOT_IN_PAST');
    const c = (await ivA.post('/api/slots').send({ start: t('10:00'), end: t('11:00') })).body;
    await ivA.post(`/api/slots/${c.id}/cancel`).send({ version: 1, reason: 'x' });
    expect((await ivA.patch(`/api/slots/${c.id}`).send({ version: 2, notes: 'x' })).body.error.code).toBe('SLOT_CANCELLED');
  });
});

describe('POST /api/slots/:id/cancel (T2.4)', () => {
  it('FREE: reason required; with reason → CANCELLED with metadata', async () => {
    const { ivA, iv } = await setup();
    const s = (await ivA.post('/api/slots').send({ start: t('10:00'), end: t('11:00') })).body;
    expect((await ivA.post(`/api/slots/${s.id}/cancel`).send({ version: 1 })).status).toBe(400);
    const res = await ivA.post(`/api/slots/${s.id}/cancel`).send({ version: 1, reason: 'Travelling' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'CANCELLED', cancelledBy: iv.id, cancelReason: 'Travelling', version: 2 });
    expect(res.body.cancelledAt).toBeTruthy();
    expect(audit.find({ action: 'SLOT_CANCELLED', entityId: s.id })[0].details).toMatchObject({ priorStatus: 'FREE', cascade: false });
  });

  async function bookedSlot(ivId: string, hrId: string) {
    const s = fixtures.createSlot({ interviewerId: ivId, startAt: '2026-12-15T04:30:00Z', durationMinutes: 60 });
    const cand = fixtures.createCandidate({ createdBy: hrId });
    const round = fixtures.bookRound({ candidateId: cand.id, slotId: s.id, bookedBy: hrId });
    return { slot: db.get<{ id: string; version: number }>('SELECT id, version FROM slots WHERE id = ?', [s.id])!, round, cand };
  }

  it('BOOKED: interviewer → 403, interviewer cascade → 403, HR without cascade → 409', async () => {
    const { ivA, hr, iv, hrUser } = await setup();
    const { slot } = await bookedSlot(iv.id, hrUser.id);
    expect((await ivA.post(`/api/slots/${slot.id}/cancel`).send({ version: slot.version, reason: 'sick' })).status).toBe(403);
    expect((await ivA.post(`/api/slots/${slot.id}/cancel`).send({ version: slot.version, reason: 'sick', cascade: true })).status).toBe(403);
    const r = await hr.post(`/api/slots/${slot.id}/cancel`).send({ version: slot.version, reason: 'sick' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('SLOT_BOOKED');
  });

  it('BOOKED + HR cascade → slot CANCELLED, round CANCELLED (SLOT_CASCADE), event + audits', async () => {
    const { hr, iv, hrUser } = await setup();
    const { slot, round } = await bookedSlot(iv.id, hrUser.id);
    const res = await hr.post(`/api/slots/${slot.id}/cancel`).send({ version: slot.version, reason: 'Interviewer sick', cascade: true });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
    const r = db.get<{ status: string; cancel_reason_code: string }>('SELECT status, cancel_reason_code FROM interview_rounds WHERE id = ?', [round.id])!;
    expect(r).toEqual({ status: 'CANCELLED', cancel_reason_code: 'SLOT_CASCADE' });
    expect(audit.find({ action: 'SLOT_CANCELLED', entityId: slot.id })[0].details).toMatchObject({ cascade: true, roundId: round.id });
    expect(audit.find({ action: 'ROUND_CANCELLED', entityId: round.id })).toHaveLength(1);
    const ev = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM domain_events WHERE type = 'round.cancelled'`)!;
    expect(ev.n).toBe(1);
  });

  it('cascade uses the registered M3 canceller, and rolls everything back if it fails', async () => {
    const { hr, iv, hrUser } = await setup();
    const { slot, round } = await bookedSlot(iv.id, hrUser.id);
    const calls: string[] = [];
    setRoundCascadeCanceller((roundId) => {
      calls.push(roundId);
      throw new Error('M3 failed');
    });
    const res = await hr.post(`/api/slots/${slot.id}/cancel`).send({ version: slot.version, reason: 'x', cascade: true });
    expect(res.status).toBe(500);
    expect(calls).toEqual([round.id]);
    expect(db.get<{ status: string }>('SELECT status FROM slots WHERE id = ?', [slot.id])!.status).toBe('BOOKED');
    expect(db.get<{ status: string }>('SELECT status FROM interview_rounds WHERE id = ?', [round.id])!.status).toBe('SCHEDULED');
    expect(audit.find({ action: 'SLOT_CANCELLED', entityId: slot.id })).toHaveLength(0);
  });

  it('started slot → 422; stale version → 409', async () => {
    const { ivA, iv } = await setup();
    const past = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-14T02:00:00Z' });
    expect((await ivA.post(`/api/slots/${past.id}/cancel`).send({ version: 1, reason: 'x' })).status).toBe(422);
    const s = (await ivA.post('/api/slots').send({ start: t('10:00'), end: t('11:00') })).body;
    expect((await ivA.post(`/api/slots/${s.id}/cancel`).send({ version: 7, reason: 'x' })).body.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('GET /api/slots (T2.2, T2.3)', () => {
  it('interviewer sees only own; naming another → 403; other id → 404', async () => {
    const { ivA, hr, iv, iv2 } = await setup();
    const mine = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-15T04:30:00Z' });
    const theirs = fixtures.createSlot({ interviewerId: iv2.id, startAt: '2026-12-15T04:30:00Z' });
    const list = await ivA.get('/api/slots');
    expect(list.status).toBe(200);
    expect(list.body.items.map((s: { id: string }) => s.id)).toEqual([mine.id]);
    expect((await ivA.get('/api/slots').query({ interviewerId: iv2.id })).status).toBe(403);
    expect((await ivA.get(`/api/slots/${theirs.id}`)).status).toBe(404);
    expect((await ivA.get(`/api/slots/${mine.id}`)).status).toBe(200);
    const all = await hr.get('/api/slots');
    expect(all.body.total).toBe(2);
    const one = await hr.get('/api/slots').query({ interviewerId: iv2.id });
    expect(one.body.items.map((s: { id: string }) => s.id)).toEqual([theirs.id]);
  });

  it('Admin and Security get 403 everywhere', async () => {
    const { iv } = await setup();
    const s = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-15T04:30:00Z' });
    for (const role of ['ADMIN', 'SECURITY'] as const) {
      const { agent } = await loginAs(role);
      expect((await agent.get('/api/slots')).status).toBe(403);
      expect((await agent.get(`/api/slots/${s.id}`)).status).toBe(403);
      expect((await agent.post('/api/slots').send({ start: t('10:00'), end: t('11:00') })).status).toBe(403);
      expect((await agent.post('/api/slots/batch').send({ slots: [] })).status).toBe(403);
      expect((await agent.patch(`/api/slots/${s.id}`).send({ version: 1 })).status).toBe(403);
      expect((await agent.post(`/api/slots/${s.id}/cancel`).send({ version: 1, reason: 'x' })).status).toBe(403);
    }
  });

  it('filters: default range today..+7 days, CANCELLED hidden, status and date filters', async () => {
    const { hr, iv, hrUser } = await setup();
    const today = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-14T08:30:00Z' });
    const day7 = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-21T12:00:00Z' });
    const day8 = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-22T04:30:00Z' });
    const cancelled = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-15T04:30:00Z' });
    fixtures.cancelSlot(cancelled.id, hrUser.id);
    const ids = (r: { body: { items: Array<{ id: string }> } }) => r.body.items.map((s) => s.id);
    expect(ids(await hr.get('/api/slots'))).toEqual([today.id, day7.id]);
    expect(ids(await hr.get('/api/slots').query({ status: 'CANCELLED' }))).toEqual([cancelled.id]);
    expect(ids(await hr.get('/api/slots').query({ status: ['FREE', 'CANCELLED'], from: '2026-12-15', to: '2026-12-22' }))).toEqual([
      cancelled.id,
      day7.id,
      day8.id,
    ]);
    // campus-local day boundary: 2026-12-22 IST starts at 2026-12-21T18:30Z
    expect(ids(await hr.get('/api/slots').query({ from: '2026-12-22', to: '2026-12-22' }))).toEqual([day8.id]);
    expect((await hr.get('/api/slots').query({ from: '2026-12-01', to: '2027-03-01' })).status).toBe(400);
    expect((await hr.get('/api/slots').query({ pageSize: 201 })).status).toBe(400);
  });

  it('bookableOnly: FREE, future, active interviewer; displayState EXPIRED/PAST', async () => {
    const { hr, iv, hrUser } = await setup();
    const inactive = createTestUser('INTERVIEWER', { active: false });
    const good = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-15T04:30:00Z' });
    const expired = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-14T02:00:00Z', durationMinutes: 30 });
    fixtures.createSlot({ interviewerId: inactive.id, startAt: '2026-12-15T04:30:00Z' });
    const booked = fixtures.createSlot({ interviewerId: iv.id, startAt: '2026-12-16T04:30:00Z' });
    const cand = fixtures.createCandidate({ createdBy: hrUser.id, name: 'S. Iyer' });
    fixtures.bookRound({ candidateId: cand.id, slotId: booked.id, bookedBy: hrUser.id });

    const b = await hr.get('/api/slots').query({ bookableOnly: 'true' });
    expect(b.body.items.map((s: { id: string }) => s.id)).toEqual([good.id]);

    const all = await hr.get('/api/slots');
    const byId = Object.fromEntries(all.body.items.map((s: { id: string }) => [s.id, s]));
    expect(byId[expired.id].displayState).toBe('EXPIRED');
    expect(byId[booked.id].booking).toMatchObject({ candidateName: 'S. Iyer', roundNumber: 1 });
    expect(byId[good.id].booking).toBeNull();
  });

  it('GET /api/slots/interviewers: HR sees active interviewers, interviewer sees self', async () => {
    const { ivA, hr, iv, iv2 } = await setup();
    createTestUser('INTERVIEWER', { active: false });
    const h = await hr.get('/api/slots/interviewers');
    expect(h.body.items.map((u: { id: string }) => u.id).sort()).toEqual([iv.id, iv2.id].sort());
    const i = await ivA.get('/api/slots/interviewers');
    expect(i.body.items.map((u: { id: string }) => u.id)).toEqual([iv.id]);
  });
});
