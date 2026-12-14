import { describe, expect, it } from 'vitest';
import { audit, clock, db, fixtures, placeholderAvatarPng, placeholderIdCardPng, storage, type UserRow } from '../../../core';
import { anonymous, loginAs, setupTestDb } from '../../../core/testing';

setupTestDb();

// 09:30 IST on 2026-12-14 (campus timezone Asia/Kolkata by default).
const NOW = '2026-12-14T04:00:00.000Z';

function world() {
  clock.set(NOW);
  const hr = fixtures.createUser({ role: 'HR' });
  const iv = fixtures.createUser({ role: 'INTERVIEWER', name: 'R. Iyer' });
  const base = clock.now().getTime();
  const at = (min: number) => new Date(base + min * 60_000);
  const mk = (name: string, opts: { phone?: string; email?: string } = {}) =>
    fixtures.createCandidate({ createdBy: hr.id, name, position: 'Backend Engineer', ...opts });
  const book = (candidateId: string, startMin: number) => {
    // a fresh interviewer per booking so test slots never overlap
    const who = fixtures.createUser({ role: 'INTERVIEWER', name: 'R. Iyer' });
    const slot = fixtures.createSlot({ interviewerId: who.id, startAt: at(startMin) });
    return fixtures.bookRound({ candidateId, slotId: slot.id, bookedBy: hr.id });
  };
  return { hr, iv, mk, book, at };
}

let keySeq = 0;
const newKey = () => `test-key-${++keySeq}-${Date.now()}`;

function submit(
  agent: Awaited<ReturnType<typeof loginAs>>['agent'],
  candidateId: string,
  fields: Record<string, string>,
  opts: { live?: boolean; id?: boolean; key?: string | null } = {},
) {
  let r = agent.post(`/api/security/candidates/${candidateId}/verifications`);
  if (opts.key !== null) r = r.set('Idempotency-Key', opts.key ?? newKey());
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  if (opts.live !== false) r = r.attach('livePhoto', placeholderAvatarPng('live'), { filename: 'live.png', contentType: 'image/png' });
  if (opts.id !== false) r = r.attach('idPhoto', placeholderIdCardPng('id'), { filename: 'id.png', contentType: 'image/png' });
  return r;
}

const count = (sql: string, params: unknown[] = []) => db.get<{ n: number }>(sql, params as never)!.n;
const eventsOf = (type: string) => db.all<{ payload: string }>('SELECT payload FROM domain_events WHERE type = ?', [type]).map((r) => JSON.parse(r.payload));

describe('T5.1 search today', () => {
  it('returns only candidates with a non-cancelled round today; matches name, email, last-4, id (AC1)', async () => {
    const w = world();
    const a = w.mk('Ásha Rao', { phone: '+919876504321', email: 'asha@example.test' });
    const b = w.mk('Bharat Tomorrow');
    const c = w.mk('Chitra Cancelled');
    w.book(a.id, 60);
    w.book(b.id, 24 * 60 + 60);
    const rc = w.book(c.id, 90);
    fixtures.cancelRound({ roundId: rc.id, by: w.hr.id });
    const { agent } = await loginAs('SECURITY');

    const all = await agent.get('/api/security/candidates/today');
    expect(all.status).toBe(200);
    expect(all.body.serverTime).toBe(NOW);
    expect(all.body.items.map((i: { candidateId: string }) => i.candidateId)).toEqual([a.id]);
    const item = all.body.items[0];
    expect(item).toMatchObject({ name: 'Ásha Rao', phoneMasked: '******4321', derivedState: 'SCHEDULED', openVisitId: null, lastVerification: null });
    expect(item.rounds[0]).toMatchObject({ roundNumber: 1, interviewerName: 'R. Iyer', status: 'SCHEDULED' });
    expect(item.thumbnailUrl).toMatch(/^\/api\/files\//);
    expect(JSON.stringify(all.body)).not.toContain('asha@example.test');

    for (const q of ['4321', 'asha', 'ASHA rao', 'asha@example.test', a.id]) {
      const r = await agent.get('/api/security/candidates/today').query({ q });
      expect(r.body.items.map((i: { candidateId: string }) => i.candidateId), q).toEqual([a.id]);
    }
    expect((await agent.get('/api/security/candidates/today').query({ q: 'bharat' })).body.items).toEqual([]);
    expect((await agent.get('/api/security/candidates/today').query({ q: 'x' })).status).toBe(400);
    expect((await agent.get('/api/security/candidates/today').query({ state: 'NOPE' })).status).toBe(400);
    expect((await agent.get('/api/security/candidates/today').query({ state: 'CHECKED_IN' })).body.items).toEqual([]);
  });

  it('sorts by first round start then name', async () => {
    const w = world();
    const late = w.mk('Zed');
    const early = w.mk('Yan');
    w.book(late.id, 120);
    w.book(early.id, 30);
    const { agent } = await loginAs('SECURITY');
    const r = await agent.get('/api/security/candidates/today');
    expect(r.body.items.map((i: { name: string }) => i.name)).toEqual(['Yan', 'Zed']);
  });
});

describe('T5.2 verify context', () => {
  it('returns registered files as signed links, eligibility, and audits REGISTERED_FILES_VIEWED', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const { agent, user } = await loginAs('SECURITY');
    const r = await agent.get(`/api/security/candidates/${a.id}/verify-context`);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toContain('no-store');
    expect(r.body.eligibility).toEqual({ canApprove: true, canReject: true, blockers: [], warnings: [] });
    expect(r.body.registered.photo.url).toMatch(/^\/api\/files\//);
    expect(r.body.registered.idDocument).toMatchObject({ type: 'PASSPORT', purged: false });
    const img = await agent.get(r.body.registered.photo.url);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    // AC3: links expire after 5 minutes
    clock.advanceMinutes(6);
    expect((await agent.get(r.body.registered.photo.url)).status).toBe(403);
    const audits = audit.find({ action: 'REGISTERED_FILES_VIEWED', candidateId: a.id });
    expect(audits).toHaveLength(1);
    expect(audits[0].actor_user_id).toBe(user.id);
    expect(audits[0].details).toEqual({ files: ['photo', 'idDocument'] });
  });

  it('404 for unknown or out-of-scope (not today) candidates', async () => {
    const w = world();
    const b = w.mk('Tomorrow');
    w.book(b.id, 24 * 60 + 60);
    const { agent } = await loginAs('SECURITY');
    expect((await agent.get(`/api/security/candidates/${b.id}/verify-context`)).body.error.code).toBe('CANDIDATE_NOT_FOUND');
    expect((await agent.get('/api/security/candidates/00000000-0000-4000-8000-000000000000/verify-context')).status).toBe(404);
  });

  it('purged registered photo → REGISTERED_PHOTO_MISSING blocker, approve 409, reject OK (AC10)', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    storage.delete(a.registered_photo_file_id!, 'SUPERSEDED');
    const { agent } = await loginAs('SECURITY');
    const ctx = await agent.get(`/api/security/candidates/${a.id}/verify-context`);
    expect(ctx.body.eligibility.canApprove).toBe(false);
    expect(ctx.body.eligibility.canReject).toBe(true);
    expect(ctx.body.eligibility.blockers).toEqual(['REGISTERED_PHOTO_MISSING']);
    expect(ctx.body.registered.photo).toMatchObject({ url: null, purged: true });
    const ap = await submit(agent, a.id, { decision: 'APPROVED' });
    expect(ap.status).toBe(409);
    expect(ap.body.error.code).toBe('REGISTERED_FILES_MISSING');
    const rj = await submit(agent, a.id, { decision: 'REJECTED', reasonCode: 'FACE_MISMATCH' });
    expect(rj.status).toBe(201);
  });
});

describe('T5.3 approve', () => {
  it('creates one APPROVED verification + visit, CHECKED_IN, audits, gate.checked_in event (AC4)', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const { agent, user } = await loginAs('SECURITY');
    const r = await submit(agent, a.id, { decision: 'APPROVED' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ derivedState: 'CHECKED_IN', verification: { decision: 'APPROVED', guardId: user.id, at: NOW } });
    expect(r.body.campusVisit).toMatchObject({ checkInAt: NOW });
    const v = db.get<{ campus_visit_id: string; live_photo_file_id: string; gate_id_file_id: string }>('SELECT * FROM verifications WHERE id = ?', [r.body.verification.id])!;
    expect(v.campus_visit_id).toBe(r.body.campusVisit.id);
    const live = storage.get(v.live_photo_file_id)!;
    expect(live).toMatchObject({ kind: 'GATE_LIVE_PHOTO', candidate_id: a.id, verification_id: r.body.verification.id });
    expect(live.attached_at).not.toBeNull();
    expect(storage.get(v.gate_id_file_id)!.kind).toBe('GATE_ID_PHOTO');
    expect(audit.find({ action: 'VERIFICATION_APPROVED', candidateId: a.id })).toHaveLength(1);
    expect(audit.find({ action: 'CHECK_IN', candidateId: a.id })[0].details).toMatchObject({ verificationId: r.body.verification.id });
    const ev = eventsOf('gate.checked_in');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ campus_visit_id: r.body.campusVisit.id, candidate_id: a.id, guard_user_id: user.id });

    const list = await agent.get('/api/security/visits?view=on-campus');
    expect(list.body.items.map((i: { candidateId: string }) => i.candidateId)).toEqual([a.id]);
    const ctx = await agent.get(`/api/security/candidates/${a.id}/verify-context`);
    expect(ctx.body.eligibility).toMatchObject({ canApprove: false, canReject: false });
    expect(ctx.body.eligibility.blockers).toContain('ALREADY_CHECKED_IN');
  });

  it('400 without idPhoto / livePhoto / Idempotency-Key; 409 with open visit; no rows created (AC5)', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const { agent } = await loginAs('SECURITY');
    expect((await submit(agent, a.id, { decision: 'APPROVED' }, { id: false })).status).toBe(400);
    expect((await submit(agent, a.id, { decision: 'APPROVED' }, { live: false })).status).toBe(400);
    expect((await submit(agent, a.id, { decision: 'APPROVED' }, { key: null })).status).toBe(400);
    expect((await submit(agent, a.id, { decision: 'MAYBE' })).status).toBe(400);
    expect(count('SELECT COUNT(*) AS n FROM verifications')).toBe(0);
    expect((await submit(agent, a.id, { decision: 'APPROVED' })).status).toBe(201);
    const again = await submit(agent, a.id, { decision: 'APPROVED' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_CHECKED_IN');
    const rej = await submit(agent, a.id, { decision: 'REJECTED', reasonCode: 'FACE_MISMATCH' });
    expect(rej.body.error.code).toBe('ALREADY_CHECKED_IN');
    expect(count('SELECT COUNT(*) AS n FROM verifications')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM campus_visits')).toBe(1);
  });

  it('same Idempotency-Key returns the same 201 body, one verification and one visit (AC6)', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const { agent } = await loginAs('SECURITY');
    const key = newKey();
    const r1 = await submit(agent, a.id, { decision: 'APPROVED' }, { key });
    const r2 = await submit(agent, a.id, { decision: 'APPROVED' }, { key });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.body).toEqual(r1.body);
    expect(count('SELECT COUNT(*) AS n FROM verifications')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM campus_visits')).toBe(1);
  });

  it('two guards approving: one 201, one 409 (E3)', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const g1 = await loginAs('SECURITY');
    const g2 = await loginAs('SECURITY');
    const [x, y] = await Promise.all([submit(g1.agent, a.id, { decision: 'APPROVED' }), submit(g2.agent, a.id, { decision: 'APPROVED' })]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    expect(count('SELECT COUNT(*) AS n FROM campus_visits')).toBe(1);
  });

  it('not scheduled today / cancelled mid-screen → 409 NOT_SCHEDULED_TODAY (E4)', async () => {
    const w = world();
    const a = w.mk('Asha');
    const r = w.book(a.id, 60);
    const { agent } = await loginAs('SECURITY');
    fixtures.cancelRound({ roundId: r.id, by: w.hr.id });
    const res = await submit(agent, a.id, { decision: 'APPROVED' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NOT_SCHEDULED_TODAY');
  });

  it("all of today's rounds done → INTERVIEW_ALREADY_COMPLETE; NO_SHOW with another round still approvable", async () => {
    const w = world();
    const a = w.mk('Asha');
    const r1 = w.book(a.id, 30);
    const r2 = w.book(a.id, 120);
    const { agent } = await loginAs('SECURITY');
    fixtures.completeRound({ roundId: r1.id, by: w.iv.id, status: 'NO_SHOW' });
    const ctx = await agent.get(`/api/security/candidates/${a.id}/verify-context`);
    expect(ctx.body.eligibility.canApprove).toBe(true);
    fixtures.completeRound({ roundId: r2.id, by: w.iv.id, status: 'NO_SHOW' });
    const ctx2 = await agent.get(`/api/security/candidates/${a.id}/verify-context`);
    expect(ctx2.body.eligibility.blockers).toEqual(['INTERVIEW_ALREADY_COMPLETE']);
    expect((await submit(agent, a.id, { decision: 'APPROVED' })).body.error.code).toBe('INTERVIEW_ALREADY_COMPLETE');
  });

  it('wrong content type → 415; oversize → 413', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const { agent } = await loginAs('SECURITY');
    const bad = await agent
      .post(`/api/security/candidates/${a.id}/verifications`)
      .set('Idempotency-Key', newKey())
      .field('decision', 'APPROVED')
      .attach('livePhoto', Buffer.from('not an image at all'), { filename: 'x.png', contentType: 'image/png' })
      .attach('idPhoto', placeholderIdCardPng('id'), { filename: 'id.png', contentType: 'image/png' });
    expect(bad.status).toBe(415);
    const big = Buffer.concat([placeholderAvatarPng('big'), Buffer.alloc(6 * 1024 * 1024)]);
    const huge = await agent
      .post(`/api/security/candidates/${a.id}/verifications`)
      .set('Idempotency-Key', newKey())
      .field('decision', 'APPROVED')
      .attach('livePhoto', big, { filename: 'x.png', contentType: 'image/png' })
      .attach('idPhoto', placeholderIdCardPng('id'), { filename: 'id.png', contentType: 'image/png' });
    expect(huge.status).toBe(413);
    expect(count('SELECT COUNT(*) AS n FROM verifications')).toBe(0);
  });
});

describe('T5.4 reject', () => {
  it('OTHER without text → 400 (AC7); reason too long → 400', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const { agent } = await loginAs('SECURITY');
    expect((await submit(agent, a.id, { decision: 'REJECTED', reasonCode: 'OTHER' })).status).toBe(400);
    expect((await submit(agent, a.id, { decision: 'REJECTED' })).status).toBe(400);
    expect((await submit(agent, a.id, { decision: 'REJECTED', reasonCode: 'OTHER', reason: 'x'.repeat(501) })).status).toBe(400);
    expect((await submit(agent, a.id, { decision: 'REJECTED', reasonCode: 'OTHER', reason: 'Came with a friend' })).status).toBe(201);
  });

  it('FACE_MISMATCH stores REJECTED with both photos, REJECTED_AT_GATE, one gate.rejected, no visit (AC8)', async () => {
    const w = world();
    const a = w.mk('Asha', { email: 'asha@example.test' });
    w.book(a.id, 60);
    const { agent, user } = await loginAs('SECURITY');
    const r = await submit(agent, a.id, { decision: 'REJECTED', reasonCode: 'FACE_MISMATCH', reason: 'Looks different' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ derivedState: 'REJECTED_AT_GATE', campusVisit: null, verification: { decision: 'REJECTED', reasonCode: 'FACE_MISMATCH' } });
    const v = db.get<{ live_photo_file_id: string | null; gate_id_file_id: string | null }>('SELECT * FROM verifications WHERE id = ?', [r.body.verification.id])!;
    expect(v.live_photo_file_id).not.toBeNull();
    expect(v.gate_id_file_id).not.toBeNull();
    expect(count('SELECT COUNT(*) AS n FROM campus_visits')).toBe(0);
    const ev = eventsOf('gate.rejected');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      verification_id: r.body.verification.id,
      candidate: { candidate_id: a.id, name: 'Asha', email: 'asha@example.test', position: 'Backend Engineer' },
      guard_user_id: user.id,
      guard_name: user.name,
      reason_code: 'FACE_MISMATCH',
      reason: 'Looks different',
      rejected_at: NOW,
    });
    expect(ev[0].rounds_today).toHaveLength(1);
    expect(ev[0].next_round).toMatchObject({ round_number: 1, interviewer_name: 'R. Iyer' });
    const aud = audit.find({ action: 'VERIFICATION_REJECTED', candidateId: a.id });
    expect(aud[0].details).toMatchObject({ reasonCode: 'FACE_MISMATCH', reason: 'Looks different' });
    const list = await agent.get('/api/security/candidates/today');
    expect(list.body.items[0]).toMatchObject({ derivedState: 'REJECTED_AT_GATE', lastVerification: { decision: 'REJECTED', reasonCode: 'FACE_MISMATCH' } });
  });

  it('NO_ID_PRESENTED needs only the live photo (E15)', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const { agent } = await loginAs('SECURITY');
    const r = await submit(agent, a.id, { decision: 'REJECTED', reasonCode: 'NO_ID_PRESENTED' }, { id: false });
    expect(r.status).toBe(201);
    expect(db.get<{ gate_id_file_id: string | null }>('SELECT gate_id_file_id FROM verifications')!.gate_id_file_id).toBeNull();
  });

  it('approve after a reject requires acknowledgement (AC9)', async () => {
    const w = world();
    const a = w.mk('Asha');
    w.book(a.id, 60);
    const { agent } = await loginAs('SECURITY');
    await submit(agent, a.id, { decision: 'REJECTED', reasonCode: 'ID_DETAILS_MISMATCH' });
    const ctx = await agent.get(`/api/security/candidates/${a.id}/verify-context`);
    expect(ctx.body.eligibility.warnings).toEqual(['PRIOR_REJECTION_TODAY']);
    expect(ctx.body.verificationsToday).toHaveLength(1);
    clock.advanceMinutes(10);
    const no = await submit(agent, a.id, { decision: 'APPROVED' });
    expect(no.status).toBe(409);
    expect(no.body.error.code).toBe('PRIOR_REJECTION_NOT_ACKNOWLEDGED');
    const yes = await submit(agent, a.id, { decision: 'APPROVED', acknowledgePriorRejection: 'true' });
    expect(yes.status).toBe(201);
    expect(yes.body.derivedState).toBe('CHECKED_IN');
    expect(audit.find({ action: 'VERIFICATION_APPROVED', candidateId: a.id })[0].details).toMatchObject({ priorRejectionAcknowledged: true });
    expect(count('SELECT COUNT(*) AS n FROM verifications')).toBe(2);
  });
});

describe('T5.5 / T5.6 campus lists', () => {
  function checkedIn(w: ReturnType<typeof world>, guard: UserRow, name: string, startMin = 30) {
    const c = w.mk(name);
    const round = w.book(c.id, startMin);
    const { visitId } = fixtures.recordVerification({ candidateId: c.id, guardId: guard.id, decision: 'APPROVED' });
    return { c, round, visitId: visitId! };
  }

  it('on-campus lists every open visit (incl. complete ones, tagged); done list only complete (AC11)', async () => {
    const w = world();
    const { agent, user } = await loginAs('SECURITY');
    const x = checkedIn(w, user, 'Xavier');
    clock.advanceMinutes(5);
    const y = checkedIn(w, user, 'Yasmin');
    const z = checkedIn(w, user, 'Zoe');
    fixtures.checkOutVisit({ visitId: z.visitId, by: user.id });
    fixtures.completeRound({ roundId: y.round.id, by: w.iv.id, result: 'PASS' });
    const on = await agent.get('/api/security/visits?view=on-campus');
    expect(on.status).toBe(200);
    expect(on.body.items.map((i: { name: string }) => i.name)).toEqual(['Xavier', 'Yasmin']);
    expect(on.body.items[1]).toMatchObject({ interviewComplete: true, completedAt: clock.nowIso(), checkedInByName: user.name });
    expect(on.body.items[0]).toMatchObject({ interviewComplete: false, completedAt: null, overstay: false });
    expect(on.body.items[0].currentOrNextRound).toMatchObject({ roundNumber: 1, status: 'SCHEDULED' });
    expect(on.body.counts).toEqual({ onCampus: 2, doneStillOnCampus: 1, overstay: 0 });
    const done = await agent.get('/api/security/visits?view=done-still-on-campus');
    expect(done.body.items.map((i: { candidateId: string }) => i.candidateId)).toEqual([y.c.id]);
    expect(x.c.id).toBeDefined();
    expect((await agent.get('/api/security/visits?view=bogus')).status).toBe(400);
  });

  it('overstay flag at threshold, alert sent shown, threshold from settings (AC12, E14)', async () => {
    const w = world();
    const { agent, user } = await loginAs('SECURITY');
    const y = checkedIn(w, user, 'Yasmin');
    clock.advanceMinutes(30);
    fixtures.completeRound({ roundId: y.round.id, by: w.iv.id, result: 'PASS' });
    clock.advanceMinutes(14);
    let r = await agent.get('/api/security/visits?view=done-still-on-campus');
    expect(r.body.items[0]).toMatchObject({ minutesSinceCompletion: 14, overstay: false, overstayAlertSentAt: null });
    expect(r.body.overstayThresholdMinutes).toBe(15);
    clock.advanceMinutes(1);
    r = await agent.get('/api/security/visits?view=done-still-on-campus');
    expect(r.body.items[0]).toMatchObject({ minutesSinceCompletion: 15, overstay: true });
    expect(r.body.counts.overstay).toBe(1);
    db.run('UPDATE campus_visits SET overstay_alert_sent_at = ? WHERE id = ?', [clock.nowIso(), y.visitId]);
    db.run('UPDATE settings SET overstay_threshold_minutes = 30 WHERE id = 1');
    r = await agent.get('/api/security/visits?view=done-still-on-campus');
    expect(r.body.items[0]).toMatchObject({ overstay: false, overstayAlertSentAt: clock.nowIso() });
    expect(r.body.overstayThresholdMinutes).toBe(30);
  });

  it('done list sorts overstays first, then longest since completion', async () => {
    const w = world();
    const { agent, user } = await loginAs('SECURITY');
    const a = checkedIn(w, user, 'Early');
    const b = checkedIn(w, user, 'Late');
    fixtures.completeRound({ roundId: b.round.id, by: w.iv.id, result: 'PASS' });
    clock.advanceMinutes(20);
    fixtures.completeRound({ roundId: a.round.id, by: w.iv.id, result: 'PASS' });
    const r = await agent.get('/api/security/visits?view=done-still-on-campus');
    expect(r.body.items.map((i: { name: string }) => i.name)).toEqual(['Late', 'Early']);
    expect(r.body.items[0].overstay).toBe(true);
  });
});

describe('T5.7 check-out', () => {
  it('complete candidate → NORMAL, leaves both lists, CHECK_OUT audit, visit.checked_out event (AC13)', async () => {
    const w = world();
    const { agent, user } = await loginAs('SECURITY');
    const c = w.mk('Asha');
    const round = w.book(c.id, 30);
    const ap = await submit(agent, c.id, { decision: 'APPROVED' });
    fixtures.completeRound({ roundId: round.id, by: w.iv.id, result: 'PASS' });
    clock.advanceMinutes(3);
    const r = await agent.post(`/api/security/visits/${ap.body.campusVisit.id}/checkout`).send({});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ visitId: ap.body.campusVisit.id, checkOutAt: clock.nowIso(), checkoutType: 'NORMAL', derivedState: 'CHECKED_OUT' });
    const lists = await agent.get('/api/security/visits?view=on-campus');
    expect(lists.body.items).toEqual([]);
    expect(lists.body.counts).toEqual({ onCampus: 0, doneStillOnCampus: 0, overstay: 0 });
    expect(audit.find({ action: 'CHECK_OUT', candidateId: c.id })[0].details).toMatchObject({ checkoutType: 'NORMAL' });
    const ev = eventsOf('visit.checked_out');
    expect(ev).toEqual([{ campus_visit_id: ap.body.campusVisit.id, candidate_id: c.id, checked_out_at: clock.nowIso(), guard_user_id: user.id, checkout_type: 'NORMAL' }]);
  });

  it('incomplete → 409 without confirm/note; EARLY with them; second → 409 ALREADY_CHECKED_OUT (AC14)', async () => {
    const w = world();
    const { agent } = await loginAs('SECURITY');
    const c = w.mk('Asha');
    w.book(c.id, 30);
    const ap = await submit(agent, c.id, { decision: 'APPROVED' });
    const url = `/api/security/visits/${ap.body.campusVisit.id}/checkout`;
    expect((await agent.post(url).send({})).body.error.code).toBe('EARLY_CHECKOUT_NOT_CONFIRMED');
    expect((await agent.post(url).send({ confirmEarly: true, note: 'no' })).status).toBe(409);
    expect((await agent.post(url).send({ confirmEarly: true, note: 'x'.repeat(501) })).status).toBe(400);
    const ok = await agent.post(url).send({ confirmEarly: true, note: 'Candidate felt unwell' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ checkoutType: 'EARLY', derivedState: 'SCHEDULED' });
    expect(audit.find({ action: 'CHECK_OUT', candidateId: c.id })[0].details).toMatchObject({ checkoutType: 'EARLY', note: 'Candidate felt unwell' });
    const again = await agent.post(url).send({});
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject({ code: 'ALREADY_CHECKED_OUT', details: { checkOutAt: ok.body.checkOutAt } });
    // re-entry with a fresh verification creates a new visit
    const re = await submit(agent, c.id, { decision: 'APPROVED' });
    expect(re.status).toBe(201);
    expect(re.body.campusVisit.id).not.toBe(ap.body.campusVisit.id);
    expect((await agent.post('/api/security/visits/00000000-0000-4000-8000-000000000000/checkout').send({})).body.error.code).toBe('VISIT_NOT_FOUND');
  });
});

describe('permissions (AC17)', () => {
  it('HR, INTERVIEWER and ADMIN get 403 on every endpoint; anonymous 401', async () => {
    const w = world();
    const c = w.mk('Asha');
    w.book(c.id, 30);
    const endpoints: Array<[string, string]> = [
      ['get', '/api/security/candidates/today'],
      ['get', `/api/security/candidates/${c.id}/verify-context`],
      ['post', `/api/security/candidates/${c.id}/verifications`],
      ['get', '/api/security/visits?view=on-campus'],
      ['post', '/api/security/visits/abc/checkout'],
    ];
    for (const role of ['HR', 'INTERVIEWER', 'ADMIN'] as const) {
      const { agent } = await loginAs(role);
      for (const [m, p] of endpoints) {
        const res = m === 'get' ? await agent.get(p) : await agent.post(p).send({});
        expect(res.status, `${role} ${m} ${p}`).toBe(403);
      }
    }
    for (const [m, p] of endpoints) {
      const res = m === 'get' ? await anonymous().get(p) : await anonymous().post(p).send({});
      expect(res.status).toBe(401);
    }
    expect(count('SELECT COUNT(*) AS n FROM stored_files WHERE kind LIKE ?', ['GATE_%'])).toBe(0);
  });
});
