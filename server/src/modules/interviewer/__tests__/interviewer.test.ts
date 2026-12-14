import { describe, expect, it } from 'vitest';
import { clock, db, parseJson, recordVerificationFixture, setTime } from './helpers';
import { createTestUser, fixtures, loginAs, setupTestDb, type LoggedIn } from '../../../core/testing';

setupTestDb();

const T0 = '2026-12-14T04:00:00.000Z';
const H = 3_600_000;
const at = (ms: number) => new Date(new Date(T0).getTime() + ms).toISOString();

interface Scenario {
  hr: ReturnType<typeof createTestUser>;
  ivs: LoggedIn[];
  candidateId: string;
  rounds: Array<{ id: string; slotId: string }>;
}

/** Candidate with N rounds, round i on interviewer ivs[i % ivs.length], starting T0+1h, +2h, ... */
async function scenario(nRounds: number, nInterviewers = 1): Promise<Scenario> {
  setTime(T0);
  const hr = createTestUser('HR');
  const ivs: LoggedIn[] = [];
  for (let i = 0; i < nInterviewers; i++) ivs.push(await loginAs('INTERVIEWER'));
  const cand = fixtures.createCandidate({ createdBy: hr.id, name: 'A. Kumar', position: 'Backend Engineer' });
  const rounds: Scenario['rounds'] = [];
  for (let i = 0; i < nRounds; i++) {
    const slot = fixtures.createSlot({ interviewerId: ivs[i % nInterviewers].user.id, startAt: at((i + 1) * H), durationMinutes: 45 });
    const r = fixtures.bookRound({ candidateId: cand.id, slotId: slot.id, bookedBy: hr.id });
    rounds.push({ id: r.id, slotId: slot.id });
  }
  return { hr, ivs, candidateId: cand.id, rounds };
}

const roundRow = (id: string) => db.get<Record<string, unknown>>('SELECT * FROM interview_rounds WHERE id = ?', [id])!;
const slotRow = (id: string) => db.get<Record<string, unknown>>('SELECT * FROM slots WHERE id = ?', [id])!;
const candRow = (id: string) => db.get<Record<string, unknown>>('SELECT * FROM candidates WHERE id = ?', [id])!;
const auditCount = (action: string, entityId?: string) =>
  db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND (? IS NULL OR entity_id = ?)`, [action, entityId ?? null, entityId ?? null])!.n;
const eventsOf = (type: string) =>
  db.all<{ payload: string }>('SELECT payload FROM domain_events WHERE type = ? ORDER BY occurred_at', [type]).map((e) => parseJson<Record<string, unknown>>(e.payload, {}));
const version = (id: string) => roundRow(id).version as number;

describe('T4.1 GET /api/interviewer/rounds', () => {
  it('lists only own rounds; past-start SCHEDULED goes to needs_outcome (AC1, AC2)', async () => {
    const s = await scenario(2, 2);
    const [a, b] = s.ivs;
    let res = await a.agent.get('/api/interviewer/rounds');
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { roundId: string }) => i.roundId)).toEqual([s.rounds[0].id]);
    expect(res.body.items[0]).toMatchObject({ roundNumber: 1, totalRounds: 2, status: 'SCHEDULED', canRecordOutcome: false, candidate: { name: 'A. Kumar' } });
    expect(res.body.items[0]).not.toHaveProperty('candidate.email');

    setTime(at(1 * H + 60_000));
    res = await a.agent.get('/api/interviewer/rounds?scope=upcoming');
    expect(res.body.items).toHaveLength(0);
    res = await a.agent.get('/api/interviewer/rounds?scope=needs_outcome');
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].canRecordOutcome).toBe(true);
    expect(res.body.counts).toEqual({ upcoming: 0, needs_outcome: 1 });

    res = await b.agent.get('/api/interviewer/rounds?scope=needs_outcome');
    expect(res.body.items).toHaveLength(0);
    res = await b.agent.get('/api/interviewer/rounds?scope=upcoming');
    expect(res.body.items.map((i: { roundId: string }) => i.roundId)).toEqual([s.rounds[1].id]);
  });

  it('past scope shows resolved rounds; rejects bad scope and non-interviewers', async () => {
    const s = await scenario(1);
    setTime(at(H + 1000));
    const iv = s.ivs[0];
    await iv.agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'PASS', version: version(s.rounds[0].id) }).expect(200);
    const res = await iv.agent.get('/api/interviewer/rounds?scope=past');
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ status: 'COMPLETED', result: 'PASS', canCorrect: true });
    expect((await iv.agent.get('/api/interviewer/rounds?scope=bogus')).status).toBe(422);
    const hr = await loginAs('HR');
    const denied = await hr.agent.get('/api/interviewer/rounds');
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('FORBIDDEN_ROLE');
  });
});

describe('T4.2 GET /api/interviewer/candidates/:id (D9)', () => {
  it('returns photo link but no contact / ID data; feedback only on own rounds (AC3)', async () => {
    const s = await scenario(2, 2);
    const [a, b] = s.ivs;
    setTime(at(H + 1000));
    await a.agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'PASS', feedback: 'Solid', version: version(s.rounds[0].id) }).expect(200);

    const res = await b.agent.get(`/api/interviewer/candidates/${s.candidateId}`);
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    for (const k of ['email', 'phone', 'idDocument', 'id_document', 'verification']) expect(text.toLowerCase()).not.toContain(k.toLowerCase());
    expect(res.body.photoUrl).toMatch(/^\/api\/files\//);
    expect(res.body.rounds).toHaveLength(2);
    expect(res.body.rounds[0]).toMatchObject({ isMine: false, result: 'PASS', feedback: null });
    expect(res.body.rounds[1]).toMatchObject({ isMine: true });

    const mine = await a.agent.get(`/api/interviewer/candidates/${s.candidateId}`);
    expect(mine.body.rounds[0].feedback).toBe('Solid');

    // photo link works, then expires (AC4)
    const photo = await a.agent.get(res.body.photoUrl);
    expect(photo.status).toBe(200);
    setTime(new Date(clock.now().getTime() + 10 * 60_000).toISOString());
    expect((await a.agent.get(res.body.photoUrl)).status).toBe(403);
  });

  it('403 for an unassigned interviewer, 404 for an unknown candidate', async () => {
    const s = await scenario(1);
    const other = await loginAs('INTERVIEWER');
    const res = await other.agent.get(`/api/interviewer/candidates/${s.candidateId}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_ASSIGNED_INTERVIEWER');
    expect((await other.agent.get('/api/interviewer/candidates/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('photo is null after the retention purge', async () => {
    const s = await scenario(1);
    const photoId = candRow(s.candidateId).registered_photo_file_id as string;
    db.run(`UPDATE stored_files SET purged_at = ?, purge_reason = 'RETENTION' WHERE id = ?`, [clock.nowIso(), photoId]);
    const res = await s.ivs[0].agent.get(`/api/interviewer/candidates/${s.candidateId}`);
    expect(res.status).toBe(200);
    expect(res.body.photoUrl).toBeNull();
    expect(res.body.photoRemoved).toBe(true);
  });
});

describe('T4.3 POST /api/rounds/:id/complete', () => {
  it('422 before start; 200 after with audit + event; 409 on repeat (AC5, AC7)', async () => {
    const s = await scenario(1);
    const iv = s.ivs[0];
    const rid = s.rounds[0].id;
    let res = await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', version: version(rid) });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('ROUND_NOT_STARTED');

    setTime(at(H));
    res = await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', feedback: '<b>ok</b>', version: version(rid) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'COMPLETED', result: 'PASS', outcomeRecordedBy: iv.user.id, feedback: '<b>ok</b>', autoCancelledRoundIds: [] });
    expect(auditCount('ROUND_COMPLETED', rid)).toBe(1);
    const meta = db.get<{ metadata: string }>(`SELECT metadata FROM audit_log WHERE action = 'ROUND_COMPLETED'`)!.metadata;
    expect(meta).not.toContain('<b>ok</b>');
    expect(eventsOf('round.completed')[0]).toMatchObject({ round_id: rid, candidate_id: s.candidateId, interviewer_id: iv.user.id, result: 'PASS' });

    const again = await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'FAIL', version: version(rid) });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ROUND_NOT_SCHEDULED');
    expect(roundRow(rid).result).toBe('PASS');
  });

  it('validates: result is mandatory (OQ-5), feedback ≤ 5000, version mismatch → 409', async () => {
    const s = await scenario(1);
    setTime(at(H));
    const iv = s.ivs[0];
    const rid = s.rounds[0].id;
    expect((await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: null, version: 1 })).status).toBe(422);
    expect((await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'MAYBE', version: 1 })).status).toBe(422);
    expect((await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', feedback: 'x'.repeat(5001), version: 1 })).status).toBe(422);
    const res = await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', version: version(rid) + 5 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
    expect((await iv.agent.post(`/api/rounds/00000000-0000-4000-8000-000000000000/complete`).send({ result: 'PASS', version: 1 })).status).toBe(404);
  });

  it('HR, Admin, Security and a non-assigned interviewer get 403 on complete / no-show / correct (AC6)', async () => {
    const s = await scenario(1);
    setTime(at(H));
    const rid = s.rounds[0].id;
    for (const who of [await loginAs('HR'), await loginAs('ADMIN'), await loginAs('SECURITY'), await loginAs('INTERVIEWER')]) {
      const v = version(rid);
      expect((await who.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', version: v })).status).toBe(403);
      expect((await who.agent.post(`/api/rounds/${rid}/no-show`).send({ version: v })).status).toBe(403);
      expect(
        (await who.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'COMPLETED', result: 'PASS', correctionReason: 'because', version: v })).status,
      ).toBe(403);
    }
    expect(roundRow(rid).status).toBe('SCHEDULED');
  });

  it('two parallel completes: exactly one succeeds (AC15)', async () => {
    const s = await scenario(1);
    setTime(at(H));
    const rid = s.rounds[0].id;
    const v = version(rid);
    const iv = s.ivs[0];
    const [r1, r2] = await Promise.all([
      iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', version: v }),
      iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'HOLD', version: v }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect(auditCount('ROUND_COMPLETED', rid)).toBe(1);
  });

  it('access follows the slot at request time (HR reschedule to another interviewer)', async () => {
    const s = await scenario(1);
    const other = await loginAs('INTERVIEWER');
    const newSlot = fixtures.createSlot({ interviewerId: other.user.id, startAt: at(H) });
    db.run(`UPDATE interview_rounds SET slot_id = ?, version = version + 1 WHERE id = ?`, [newSlot.id, s.rounds[0].id]);
    setTime(at(H));
    const res = await s.ivs[0].agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'PASS', version: version(s.rounds[0].id) });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_ASSIGNED_INTERVIEWER');
  });
});

describe('T4.4 POST /api/rounds/:id/no-show', () => {
  it('NO_SHOW on round 1 of 2 leaves round 2 SCHEDULED and the candidate not complete (AC8)', async () => {
    const s = await scenario(2);
    setTime(at(H));
    const iv = s.ivs[0];
    const res = await iv.agent.post(`/api/rounds/${s.rounds[0].id}/no-show`).send({ note: 'Did not turn up', version: version(s.rounds[0].id) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'NO_SHOW', result: null, noShowNote: 'Did not turn up', autoCancelledRoundIds: [] });
    expect(roundRow(s.rounds[1].id).status).toBe('SCHEDULED');
    expect(candRow(s.candidateId).interview_completed_at).toBeNull();
    expect(auditCount('ROUND_NO_SHOW', s.rounds[0].id)).toBe(1);
    expect(eventsOf('round.no_show')).toHaveLength(1);
  });

  it('all rounds NO_SHOW → complete with LAST_ROUND_DONE', async () => {
    const s = await scenario(1);
    setTime(at(H));
    const res = await s.ivs[0].agent.post(`/api/rounds/${s.rounds[0].id}/no-show`).send({ version: version(s.rounds[0].id) });
    expect(res.body.candidate).toMatchObject({ completionReason: 'LAST_ROUND_DONE', interviewCompletedAt: at(H) });
  });

  it('rejects a long note and an early no-show', async () => {
    const s = await scenario(1);
    const iv = s.ivs[0];
    const rid = s.rounds[0].id;
    expect((await iv.agent.post(`/api/rounds/${rid}/no-show`).send({ version: 1 })).body.error.code).toBe('ROUND_NOT_STARTED');
    setTime(at(H));
    expect((await iv.agent.post(`/api/rounds/${rid}/no-show`).send({ note: 'x'.repeat(1001), version: 1 })).status).toBe(422);
  });
});

describe('T4.5 completion logic', () => {
  it('2 rounds PASS/PASS: timestamp set at the time of the last outcome (AC9, D3)', async () => {
    const s = await scenario(2);
    const iv = s.ivs[0];
    setTime(at(H + 5 * 60_000));
    let res = await iv.agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'PASS', version: version(s.rounds[0].id) });
    expect(res.body.candidate.interviewCompletedAt).toBeNull();
    setTime(at(5 * H)); // recorded late
    res = await iv.agent.post(`/api/rounds/${s.rounds[1].id}/complete`).send({ result: 'PASS', version: version(s.rounds[1].id) });
    expect(res.body.candidate).toMatchObject({ interviewCompletedAt: at(5 * H), completionReason: 'LAST_ROUND_DONE' });
    expect(candRow(s.candidateId).interview_completed_at).toBe(at(5 * H));
    expect(eventsOf('candidate.interview_completed')).toHaveLength(1);
    expect(eventsOf('candidate.interview_completed')[0]).toMatchObject({ candidate_id: s.candidateId, completion_reason: 'LAST_ROUND_DONE' });
  });

  it('checked-in candidate becomes INTERVIEW_COMPLETE', async () => {
    const s = await scenario(1);
    const guard = createTestUser('SECURITY');
    setTime(at(H - 10 * 60_000));
    recordVerificationFixture(s.candidateId, guard.id);
    setTime(at(H));
    const res = await s.ivs[0].agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'PASS', version: version(s.rounds[0].id) });
    expect(res.body.candidate.derivedState).toBe('INTERVIEW_COMPLETE');
  });

  it('3 rounds: round 1 FAIL cancels rounds 2 and 3, frees slots, REJECTED_MIDWAY (AC10, D4)', async () => {
    const s = await scenario(3, 2);
    setTime(at(H));
    const a = s.ivs[0];
    const res = await a.agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'FAIL', version: version(s.rounds[0].id) });
    expect(res.status).toBe(200);
    expect(new Set(res.body.autoCancelledRoundIds)).toEqual(new Set([s.rounds[1].id, s.rounds[2].id]));
    for (const r of s.rounds.slice(1)) {
      expect(roundRow(r.id)).toMatchObject({ status: 'CANCELLED', cancel_reason_code: 'AUTO_AFTER_FAIL' });
      expect(slotRow(r.slotId).status).toBe('FREE');
      expect(auditCount('ROUND_AUTO_CANCELLED', r.id)).toBe(1);
      expect(auditCount('SLOT_FREED', r.slotId)).toBe(1);
    }
    expect(slotRow(s.rounds[0].slotId).status).toBe('BOOKED');
    expect(res.body.candidate).toMatchObject({ completionReason: 'REJECTED_MIDWAY', interviewCompletedAt: at(H) });
    const cancelled = eventsOf('round.cancelled');
    expect(cancelled).toHaveLength(2);
    for (const e of cancelled) expect(e).toMatchObject({ reason: 'AUTO_AFTER_FAIL', cancel_reason_code: 'AUTO_AFTER_FAIL', triggering_round_id: s.rounds[0].id });
    const r2evt = cancelled.find((e) => e.round_id === s.rounds[1].id)!;
    expect((r2evt.slot as { interviewer_user_id: string }).interviewer_user_id).toBe(s.ivs[1].user.id);
    // Round 2's interviewer completing now gets 409
    const late = await s.ivs[1].agent.post(`/api/rounds/${s.rounds[1].id}/complete`).send({ result: 'PASS', version: version(s.rounds[1].id) });
    expect(late.status).toBe(409);
  });

  it('FAIL in the last round: nothing cancelled, REJECTED_MIDWAY', async () => {
    const s = await scenario(2);
    setTime(at(2 * H));
    const iv = s.ivs[0];
    await iv.agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'PASS', version: version(s.rounds[0].id) }).expect(200);
    const res = await iv.agent.post(`/api/rounds/${s.rounds[1].id}/complete`).send({ result: 'FAIL', version: version(s.rounds[1].id) });
    expect(res.body.autoCancelledRoundIds).toEqual([]);
    expect(res.body.candidate.completionReason).toBe('REJECTED_MIDWAY');
  });

  it('HOLD on round 1 of 2 does not complete; HOLD on the last open round does (AC11)', async () => {
    const s = await scenario(2);
    setTime(at(2 * H));
    const iv = s.ivs[0];
    let res = await iv.agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'HOLD', version: version(s.rounds[0].id) });
    expect(res.body.candidate.interviewCompletedAt).toBeNull();
    expect(roundRow(s.rounds[1].id).status).toBe('SCHEDULED');
    res = await iv.agent.post(`/api/rounds/${s.rounds[1].id}/complete`).send({ result: 'HOLD', version: version(s.rounds[1].id) });
    expect(res.body.candidate.completionReason).toBe('LAST_ROUND_DONE');
  });

  it('a failing slot release rolls everything back (AC14)', async () => {
    const s = await scenario(2);
    setTime(at(H));
    db.exec(`CREATE TRIGGER test_block_slot_update BEFORE UPDATE ON slots BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    const res = await s.ivs[0].agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'FAIL', version: version(s.rounds[0].id) });
    expect(res.status).toBe(500);
    expect(roundRow(s.rounds[0].id).status).toBe('SCHEDULED');
    expect(roundRow(s.rounds[1].id).status).toBe('SCHEDULED');
    expect(candRow(s.candidateId).interview_completed_at).toBeNull();
    expect(auditCount('ROUND_COMPLETED')).toBe(0);
    expect(eventsOf('round.completed')).toHaveLength(0);
  });

  it('HR booking a new round reopens the candidate (interview_reopened)', async () => {
    const s = await scenario(1);
    setTime(at(H));
    await s.ivs[0].agent.post(`/api/rounds/${s.rounds[0].id}/complete`).send({ result: 'HOLD', version: version(s.rounds[0].id) }).expect(200);
    const slot = fixtures.createSlot({ interviewerId: s.ivs[0].user.id, startAt: at(3 * H) });
    fixtures.bookRound({ candidateId: s.candidateId, slotId: slot.id, bookedBy: s.hr.id });
    expect(candRow(s.candidateId).interview_completed_at).toBeNull();
    expect(eventsOf('candidate.interview_reopened')).toHaveLength(1);
  });
});

describe('PATCH /api/rounds/:id/outcome (correction)', () => {
  it('correction keeps interviewCompletedAt unchanged (AC12) and emits round.outcome_corrected', async () => {
    const s = await scenario(1);
    setTime(at(H));
    const iv = s.ivs[0];
    const rid = s.rounds[0].id;
    await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', feedback: 'fine', version: version(rid) }).expect(200);
    setTime(at(3 * H));
    const res = await iv.agent
      .patch(`/api/rounds/${rid}/outcome`)
      .send({ status: 'COMPLETED', result: 'FAIL', feedback: 'changed my mind', correctionReason: 'Missed a red flag', version: version(rid) });
    expect(res.status).toBe(200);
    expect(res.body.candidate).toMatchObject({ interviewCompletedAt: at(H), completionReason: 'REJECTED_MIDWAY' });
    expect(res.body.lastCorrectedAt).toBe(at(3 * H));
    expect(res.body.outcomeRecordedAt).toBe(at(H));
    expect(eventsOf('round.outcome_corrected')[0]).toMatchObject({
      before: { status: 'COMPLETED', result: 'PASS' },
      after: { status: 'COMPLETED', result: 'FAIL' },
      reason: 'Missed a red flag',
    });
    const meta = parseJson<Record<string, unknown>>(
      db.get<{ metadata: string }>(`SELECT metadata FROM audit_log WHERE action = 'ROUND_OUTCOME_CORRECTED'`)!.metadata,
      {},
    );
    expect(meta).toMatchObject({ feedbackChanged: true, reason: 'Missed a red flag' });
    expect(JSON.stringify(meta)).not.toContain('changed my mind');
  });

  it('correction to FAIL cascades; FAIL → PASS does not restore cancelled rounds (AC13)', async () => {
    const s = await scenario(2);
    setTime(at(H));
    const iv = s.ivs[0];
    const rid = s.rounds[0].id;
    await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', version: version(rid) }).expect(200);
    let res = await iv.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'COMPLETED', result: 'FAIL', correctionReason: 'Wrong button', version: version(rid) });
    expect(res.body.autoCancelledRoundIds).toEqual([s.rounds[1].id]);
    res = await iv.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'COMPLETED', result: 'PASS', correctionReason: 'Wrong again', version: version(rid) });
    expect(res.status).toBe(200);
    expect(roundRow(s.rounds[1].id).status).toBe('CANCELLED');
    expect(res.body.notice).toMatch(/not restored/);
    expect(res.body.candidate).toMatchObject({ completionReason: 'LAST_ROUND_DONE', interviewCompletedAt: at(H) });
  });

  it('window closed → 422; missing reason → 422; result with NO_SHOW → 422; not resolved → 409', async () => {
    const s = await scenario(2);
    setTime(at(H));
    const iv = s.ivs[0];
    const rid = s.rounds[0].id;
    let res = await iv.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'COMPLETED', result: 'PASS', correctionReason: 'Reason here', version: version(rid) });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ROUND_NOT_RESOLVED');
    await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', version: version(rid) }).expect(200);
    expect((await iv.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'COMPLETED', result: 'HOLD', version: version(rid) })).status).toBe(422);
    expect((await iv.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'COMPLETED', result: 'HOLD', correctionReason: 'abc', version: version(rid) })).status).toBe(422);
    expect((await iv.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'NO_SHOW', result: 'PASS', correctionReason: 'Reason here', version: version(rid) })).status).toBe(422);
    // NO_SHOW correction works within the window
    res = await iv.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'NO_SHOW', correctionReason: 'Was not them', version: version(rid) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'NO_SHOW', result: null });
    setTime(at(H + 24 * H));
    res = await iv.agent.patch(`/api/rounds/${rid}/outcome`).send({ status: 'COMPLETED', result: 'PASS', correctionReason: 'Reason here', version: version(rid) });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('CORRECTION_WINDOW_CLOSED');
  });

  it('HR override works after the window (OQ-15); interviewers cannot use it', async () => {
    const s = await scenario(1);
    setTime(at(H));
    const iv = s.ivs[0];
    const rid = s.rounds[0].id;
    await iv.agent.post(`/api/rounds/${rid}/complete`).send({ result: 'PASS', version: version(rid) }).expect(200);
    setTime(at(48 * H));
    const body = { status: 'COMPLETED', result: 'HOLD', correctionReason: 'Panel review outcome', version: version(rid) };
    expect((await iv.agent.post(`/api/rounds/${rid}/outcome-override`).send(body)).status).toBe(403);
    const hr = await loginAs(s.hr);
    const res = await hr.agent.post(`/api/rounds/${rid}/outcome-override`).send(body);
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('HOLD');
    const meta = db.get<{ metadata: string; actor_role: string }>(`SELECT metadata, actor_role FROM audit_log WHERE action = 'ROUND_OUTCOME_CORRECTED'`)!;
    expect(meta.actor_role).toBe('HR');
    expect(parseJson<{ override: boolean }>(meta.metadata, { override: false }).override).toBe(true);
  });
});
