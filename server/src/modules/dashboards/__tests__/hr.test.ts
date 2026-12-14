import { beforeEach, describe, expect, it } from 'vitest';
import { clock, db, storage } from '../../../core';
import { anonymous, createTestApp, fixtures, loginAs, setupTestDb } from '../../../core/testing';

setupTestDb();

// 10:30 in Asia/Kolkata on 14 Dec 2026.
const NOW = '2026-12-14T05:00:00.000Z';
const at = (hhmmUtc: string) => `2026-12-14T${hhmmUtc}:00.000Z`;

function world() {
  const hr = fixtures.createUser({ role: 'HR', name: 'Hema HR' });
  const guard = fixtures.createUser({ role: 'SECURITY', name: 'Gita Guard' });
  const iv = fixtures.createUser({ role: 'INTERVIEWER', name: 'Ivan Interviewer' });
  const iv2 = fixtures.createUser({ role: 'INTERVIEWER', name: 'Isha Interviewer' });
  return { hr, guard, iv, iv2 };
}

beforeEach(() => {
  clock.set(NOW);
  createTestApp();
});

describe('HR dashboard: today schedule (AC 1)', () => {
  it('lists today rounds sorted by start, hides cancelled unless asked, and summarises', async () => {
    const w = world();
    const c = fixtures.createCandidate({ createdBy: w.hr.id, name: 'Ravi Kumar' });
    const s2 = fixtures.createSlot({ interviewerId: w.iv.id, startAt: at('08:00') });
    const s1 = fixtures.createSlot({ interviewerId: w.iv2.id, startAt: at('06:00') });
    const s3 = fixtures.createSlot({ interviewerId: w.iv.id, startAt: at('10:00') });
    fixtures.bookRound({ candidateId: c.id, slotId: s1.id, bookedBy: w.hr.id, roundNumber: 1 });
    fixtures.bookRound({ candidateId: c.id, slotId: s2.id, bookedBy: w.hr.id, roundNumber: 2 });
    const r3 = fixtures.bookRound({ candidateId: c.id, slotId: s3.id, bookedBy: w.hr.id, roundNumber: 3 });
    fixtures.cancelRound({ roundId: r3.id, by: w.hr.id });
    // A round tomorrow is not on today's schedule.
    const sTomorrow = fixtures.createSlot({ interviewerId: w.iv2.id, startAt: '2026-12-15T06:00:00.000Z' });
    const other = fixtures.createCandidate({ createdBy: w.hr.id });
    fixtures.bookRound({ candidateId: other.id, slotId: sTomorrow.id, bookedBy: w.hr.id });

    const { agent } = await loginAs(w.hr);
    const res = await agent.get('/api/dashboard/hr/today');
    expect(res.status).toBe(200);
    expect(res.body.date).toBe('2026-12-14');
    expect(res.body.rounds).toHaveLength(2);
    expect(res.body.rounds.map((r: { start_time: string }) => r.start_time)).toEqual([at('06:00'), at('08:00')]);
    expect(res.body.rounds[0]).toMatchObject({
      round_number: 1,
      round_status: 'SCHEDULED',
      candidate: { id: c.id, name: 'Ravi Kumar', derived_state: 'SCHEDULED' },
      interviewer: { id: w.iv2.id, name: 'Isha Interviewer', active: true },
    });
    expect(res.body.summary).toEqual({ total: 2, scheduled: 2, completed: 0, no_show: 0, cancelled: 1 });

    const withCancelled = await agent.get('/api/dashboard/hr/today?include_cancelled=true');
    expect(withCancelled.body.rounds).toHaveLength(3);
    expect(withCancelled.body.summary.total).toBe(2);

    const tomorrow = await agent.get('/api/dashboard/hr/today?date=2026-12-15');
    expect(tomorrow.body.rounds).toHaveLength(1);
  });

  it('marks deactivated interviewers and rejects a bad date', async () => {
    const w = world();
    const c = fixtures.createCandidate({ createdBy: w.hr.id });
    const s = fixtures.createSlot({ interviewerId: w.iv.id, startAt: at('06:00') });
    fixtures.bookRound({ candidateId: c.id, slotId: s.id, bookedBy: w.hr.id });
    db.run('UPDATE users SET active = 0 WHERE id = ?', [w.iv.id]);
    const { agent } = await loginAs(w.hr);
    const res = await agent.get('/api/dashboard/hr/today');
    expect(res.body.rounds[0].interviewer.active).toBe(false);
    const bad = await agent.get('/api/dashboard/hr/today?date=14-12-2026');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('HR dashboard: state tiles (AC 2, 5)', () => {
  it('moves the candidate across tiles and always adds up to the cohort', async () => {
    const w = world();
    const c = fixtures.createCandidate({ createdBy: w.hr.id, name: 'Asha' });
    const bystander = fixtures.createCandidate({ createdBy: w.hr.id, name: 'Bystander' });
    const s1 = fixtures.createSlot({ interviewerId: w.iv.id, startAt: at('06:00') });
    const s2 = fixtures.createSlot({ interviewerId: w.iv2.id, startAt: at('07:00') });
    const s3 = fixtures.createSlot({ interviewerId: w.iv.id, startAt: at('09:00') });
    const r1 = fixtures.bookRound({ candidateId: c.id, slotId: s1.id, bookedBy: w.hr.id });
    const r2 = fixtures.bookRound({ candidateId: c.id, slotId: s2.id, bookedBy: w.hr.id });
    fixtures.bookRound({ candidateId: bystander.id, slotId: s3.id, bookedBy: w.hr.id });
    const { agent } = await loginAs(w.hr);

    const tiles = async () => {
      const res = await agent.get('/api/dashboard/hr/candidate-states');
      expect(res.status).toBe(200);
      const sum = Object.values(res.body.counts as Record<string, number>).reduce((a, b) => a + b, 0);
      expect(sum).toBe(res.body.total);
      return res.body;
    };

    expect((await tiles()).counts).toMatchObject({ SCHEDULED: 2, CHECKED_IN: 0 });
    const { visitId } = fixtures.recordVerification({ candidateId: c.id, guardId: w.guard.id, decision: 'APPROVED' });
    expect((await tiles()).counts).toMatchObject({ SCHEDULED: 1, CHECKED_IN: 1 });
    fixtures.completeRound({ roundId: r1.id, by: w.iv.id, result: 'PASS' });
    fixtures.completeRound({ roundId: r2.id, by: w.iv2.id, result: 'PASS' });
    expect((await tiles()).counts).toMatchObject({ SCHEDULED: 1, CHECKED_IN: 0, INTERVIEW_COMPLETE: 1 });

    const list = await agent.get('/api/dashboard/hr/candidates?state=INTERVIEW_COMPLETE');
    expect(list.body.items.map((i: { id: string }) => i.id)).toEqual([c.id]);
    expect(list.body.items[0].completed_at).toBeTruthy();
    expect(list.body.items[0].checked_in_at).toBeTruthy();

    fixtures.checkOutVisit({ visitId: visitId!, by: w.guard.id });
    const final = await tiles();
    expect(final.counts).toMatchObject({ SCHEDULED: 1, INTERVIEW_COMPLETE: 0, CHECKED_OUT: 1 });
    expect(final.total).toBe(2);

    const sched = await agent.get('/api/dashboard/hr/candidates?state=SCHEDULED');
    expect(sched.body.items.map((i: { id: string }) => i.id)).toEqual([bystander.id]);
    expect(sched.body.items[0].next_round_start).toBe(at('09:00'));
  });

  it('keeps a gate-rejected candidate in the cohort after HR cancels the rounds', async () => {
    const w = world();
    const c = fixtures.createCandidate({ createdBy: w.hr.id });
    const s = fixtures.createSlot({ interviewerId: w.iv.id, startAt: at('06:00') });
    const r = fixtures.bookRound({ candidateId: c.id, slotId: s.id, bookedBy: w.hr.id });
    fixtures.recordVerification({ candidateId: c.id, guardId: w.guard.id, decision: 'REJECTED', reason: 'Photo does not match' });
    fixtures.cancelRound({ roundId: r.id, by: w.hr.id });
    const { agent } = await loginAs(w.hr);
    const res = await agent.get('/api/dashboard/hr/candidate-states');
    expect(res.body.total).toBe(1);
    expect(res.body.counts.REJECTED_AT_GATE).toBe(1);
    const list = await agent.get('/api/dashboard/hr/candidates?state=REJECTED_AT_GATE');
    expect(list.body.items).toHaveLength(1);
  });

  it('shows zeros on an empty day and validates the state', async () => {
    const { agent } = await loginAs('HR');
    const res = await agent.get('/api/dashboard/hr/candidate-states');
    expect(res.body.total).toBe(0);
    expect(res.body.counts).toEqual({ SCHEDULED: 0, CHECKED_IN: 0, INTERVIEW_COMPLETE: 0, CHECKED_OUT: 0, REJECTED_AT_GATE: 0 });
    const bad = await agent.get('/api/dashboard/hr/candidates?state=NOPE');
    expect(bad.status).toBe(400);
  });
});

describe('HR dashboard: gate rejections (AC 3, 4)', () => {
  it('lists newest first with reason and guard, pages with a cursor, and serves 4 images', async () => {
    const w = world();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const c = fixtures.createCandidate({ createdBy: w.hr.id, name: `Rej ${i}` });
      ids.push(fixtures.recordVerification({ candidateId: c.id, guardId: w.guard.id, decision: 'REJECTED', reason: `Reason ${i}`, at: at(`0${i + 1}:00`) }).verificationId);
    }
    // An approval is not a rejection; an old rejection (> 7 days) is outside the default range.
    const ok = fixtures.createCandidate({ createdBy: w.hr.id });
    fixtures.recordVerification({ candidateId: ok.id, guardId: w.guard.id, decision: 'APPROVED' });
    const old = fixtures.createCandidate({ createdBy: w.hr.id });
    fixtures.recordVerification({ candidateId: old.id, guardId: w.guard.id, decision: 'REJECTED', at: '2026-12-01T05:00:00.000Z' });

    const { agent } = await loginAs(w.hr);
    const page1 = await agent.get('/api/dashboard/hr/gate-rejections?limit=2');
    expect(page1.status).toBe(200);
    expect(page1.body.items.map((i: { verification_id: string }) => i.verification_id)).toEqual([ids[2], ids[1]]);
    expect(page1.body.items[0]).toMatchObject({ reason: 'Reason 2', guard: { name: 'Gita Guard' }, candidate: { name: 'Rej 2' }, files_available: true });
    const page2 = await agent.get(`/api/dashboard/hr/gate-rejections?limit=2&cursor=${page1.body.next_cursor}`);
    expect(page2.body.items.map((i: { verification_id: string }) => i.verification_id)).toEqual([ids[0]]);
    expect(page2.body.next_cursor).toBeNull();

    const files = await agent.get(`/api/dashboard/hr/gate-rejections/${ids[2]}/files`);
    expect(files.status).toBe(200);
    for (const k of ['live_photo_url', 'gate_id_url', 'registered_photo_url', 'registered_id_url']) expect(files.body[k]).toMatch(/^\/api\/files\//);
    expect(files.body.expires_at).toBeTruthy();
    const img = await agent.get(files.body.live_photo_url);
    expect(img.status).toBe(200);
    expect(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'FILE_LINK_ISSUED'`)!.n).toBe(4);

    const approvedId = db.get<{ id: string }>(`SELECT id FROM verifications WHERE decision = 'APPROVED'`)!.id;
    expect((await agent.get(`/api/dashboard/hr/gate-rejections/${approvedId}/files`)).status).toBe(404);
  });

  it('after a retention purge the rejection stays, files are marked deleted and the files endpoint returns 410', async () => {
    const w = world();
    const c = fixtures.createCandidate({ createdBy: w.hr.id });
    const { verificationId } = fixtures.recordVerification({ candidateId: c.id, guardId: w.guard.id, decision: 'REJECTED', reason: 'No match' });
    clock.advanceDays(15);
    const fileIds = db.all<{ id: string }>('SELECT id FROM stored_files WHERE candidate_id = ?', [c.id]).map((r) => r.id);
    expect(fileIds).toHaveLength(4);
    for (const id of fileIds) storage.delete(id, 'RETENTION');
    db.run('UPDATE verifications SET files_purged_at = ? WHERE id = ?', [clock.nowIso(), verificationId]);

    const { agent } = await loginAs(w.hr);
    const list = await agent.get(`/api/dashboard/hr/gate-rejections?from=2026-12-01T00:00:00Z`);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ reason: 'No match', files_available: false });
    expect(list.body.items[0].files_purged_at).toBeTruthy();
    const files = await agent.get(`/api/dashboard/hr/gate-rejections/${verificationId}/files`);
    expect(files.status).toBe(410);
    expect(files.body.error.code).toBe('FILES_PURGED');
    expect(files.body.error.details.purged_at).toBeTruthy();
  });

  it('returns null for each purged image when some remain', async () => {
    const w = world();
    const c = fixtures.createCandidate({ createdBy: w.hr.id });
    const { verificationId } = fixtures.recordVerification({ candidateId: c.id, guardId: w.guard.id, decision: 'REJECTED' });
    const live = db.get<{ live_photo_file_id: string }>('SELECT live_photo_file_id FROM verifications WHERE id = ?', [verificationId])!;
    storage.delete(live.live_photo_file_id, 'RETENTION');
    const { agent } = await loginAs(w.hr);
    const files = await agent.get(`/api/dashboard/hr/gate-rejections/${verificationId}/files`);
    expect(files.status).toBe(200);
    expect(files.body.live_photo_url).toBeNull();
    expect(files.body.gate_id_url).toMatch(/^\/api\/files\//);
  });

  it('validates the range and cursor', async () => {
    const { agent } = await loginAs('HR');
    expect((await agent.get('/api/dashboard/hr/gate-rejections?from=2026-12-10T00:00:00Z&to=2026-12-01T00:00:00Z')).status).toBe(400);
    expect((await agent.get('/api/dashboard/hr/gate-rejections?limit=0')).status).toBe(400);
    expect((await agent.get('/api/dashboard/hr/gate-rejections?cursor=garbage!')).status).toBe(400);
  });
});

describe('HR dashboard: permissions (AC 17)', () => {
  const paths = [
    '/api/dashboard/hr/today',
    '/api/dashboard/hr/candidate-states',
    '/api/dashboard/hr/candidates?state=SCHEDULED',
    '/api/dashboard/hr/gate-rejections',
    '/api/dashboard/hr/gate-rejections/00000000-0000-4000-8000-000000000000/files',
  ];
  it.each(['ADMIN', 'INTERVIEWER', 'SECURITY'] as const)('%s gets 403 on every HR endpoint', async (role) => {
    const { agent } = await loginAs(role);
    for (const p of paths) {
      const res = await agent.get(p);
      expect(res.status, p).toBe(403);
    }
  });
  it('anonymous gets 401', async () => {
    for (const p of paths) expect((await anonymous().get(p)).status).toBe(401);
  });
});
