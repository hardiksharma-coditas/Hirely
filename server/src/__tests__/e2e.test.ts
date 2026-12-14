// Cross-module end-to-end checks (tasks.md V1–V4). Every step being verified goes through the real
// HTTP API; fixtures are only used to create users. Background jobs are run via their exported entry
// points with an explicit `now`, emails go to the in-memory transport.
//
// Campus timezone is Asia/Kolkata (UTC+05:30, the default). Setup happens on Mon 14 Dec 2026 09:30 IST;
// the interview day is Tue 15 Dec 2026 with rounds at 10:00–10:45 and 11:00–11:45 IST.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { audit, clock, db, events, localDiskBackend, placeholderAvatarPng, placeholderIdCardPng, type Role } from '../core';
import { anonymous, createTestApp, loginAs, setupTestDb, type LoggedIn } from '../core/testing';
import { consent, pdf, png } from '../modules/candidates/__tests__/helpers';
import { MemoryEmailSender, runNotificationSender, runOverstayCheck, runRetentionPurge, setEmailSender } from '../modules/notifications';

setupTestDb();

const MIN = 60_000;
const DAY = 86_400_000;
const SETUP_AT = '2026-12-14T04:00:00.000Z'; // Mon 09:30 IST
const ist = (hhmm: string, day = '2026-12-15') => `${day}T${hhmm}:00+05:30`;
const iso = (ms: number) => new Date(ms).toISOString();
const noJitter = { random: () => 0.5 };

/** Freeze the clock and keep every test session alive across big jumps (session idle timeout). */
function setTime(at: string | number): void {
  const s = typeof at === 'number' ? iso(at) : new Date(at).toISOString();
  clock.set(s);
  db.run('UPDATE sessions SET last_seen_at = ?, expires_at = ?', [s, iso(Date.parse(s) + 365 * DAY)]);
}

let mail: MemoryEmailSender;
beforeEach(() => {
  setTime(SETUP_AT);
  createTestApp();
  mail = new MemoryEmailSender();
  setEmailSender(mail);
});
afterEach(() => setEmailSender(null));

let keySeq = 0;
function verify(guard: LoggedIn, candidateId: string, fields: Record<string, string>) {
  let r = guard.agent.post(`/api/security/candidates/${candidateId}/verifications`).set('Idempotency-Key', `e2e-${++keySeq}-${Date.now()}`);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  return r
    .attach('livePhoto', placeholderAvatarPng('live'), { filename: 'live.png', contentType: 'image/png' })
    .attach('idPhoto', placeholderIdCardPng('id'), { filename: 'id.png', contentType: 'image/png' });
}

const ids = (res: { body: { items: Array<{ candidateId: string }> } }) => res.body.items.map((i) => i.candidateId);
const count = (sql: string, params: unknown[] = []) => db.get<{ n: number }>(sql, params as never)!.n;
const storedFiles = (candidateId: string) =>
  db.all<{ id: string; kind: string; storage_key: string; purged_at: string | null }>('SELECT id, kind, storage_key, purged_at FROM stored_files WHERE candidate_id = ?', [candidateId]);

/**
 * Day before: HR registers the candidate (multipart), the interviewer opens 2 slots, HR books 2 rounds.
 * Returns the logged-in actors plus ids.
 */
async function bookedViaApi() {
  const hr = await loginAs('HR');
  const iv = await loginAs('INTERVIEWER');
  const guard = await loginAs('SECURITY');

  const created = await hr.agent
    .post('/api/candidates')
    .field('name', 'Asha Kumar')
    .field('email', 'asha.kumar@example.test')
    .field('phone', '9876504321')
    .field('position', 'Backend Engineer')
    .field('idDocumentType', 'PASSPORT')
    .field('consent', consent())
    .attach('photo', png(), 'photo.png')
    .attach('idDocument', pdf(), 'id.pdf');
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const candidateId: string = created.body.id;
  expect(storedFiles(candidateId).map((f) => f.kind).sort()).toEqual(['REGISTERED_ID_DOCUMENT', 'REGISTERED_PHOTO']);

  const s1 = await iv.agent.post('/api/slots').send({ start: ist('10:00'), end: ist('10:45') });
  const s2 = await iv.agent.post('/api/slots').send({ start: ist('11:00'), end: ist('11:45') });
  expect([s1.status, s2.status]).toEqual([201, 201]);
  expect(s1.body).toMatchObject({ status: 'FREE' });

  const r1 = await hr.agent.post(`/api/candidates/${candidateId}/rounds`).send({ slotId: s1.body.id });
  const r2 = await hr.agent.post(`/api/candidates/${candidateId}/rounds`).send({ slotId: s2.body.id });
  expect([r1.status, r2.status]).toEqual([201, 201]);
  expect([r1.body.roundNumber, r2.body.roundNumber]).toEqual([1, 2]);

  await events.flush();
  return {
    hr,
    iv,
    guard,
    candidateId,
    rounds: [r1.body.id as string, r2.body.id as string],
    lastRoundEnd: Date.parse(ist('11:45')),
  };
}

const roundVersion = (id: string) => db.get<{ version: number }>('SELECT version FROM interview_rounds WHERE id = ?', [id])!.version;

async function complete(iv: LoggedIn, roundId: string) {
  const res = await iv.agent.post(`/api/rounds/${roundId}/complete`).send({ result: 'PASS', version: roundVersion(roundId) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
}

describe('V1 happy path', () => {
  it('book 2 rounds → approve → on campus → both rounds done → done-still-on-campus → one overstay alert → check-out clears both lists', async () => {
    const w = await bookedViaApi();

    // Booking emails reached the outbox: 2 rounds × (candidate + interviewer).
    const notes = db.all<{ template_key: string; status: string }>('SELECT template_key, status FROM notifications ORDER BY created_at, rowid');
    expect(notes.map((n) => n.template_key).sort()).toEqual(['ROUND_BOOKED_CANDIDATE', 'ROUND_BOOKED_CANDIDATE', 'ROUND_BOOKED_INTERVIEWER', 'ROUND_BOOKED_INTERVIEWER']);
    const sent = await runNotificationSender(clock.now(), noJitter);
    expect(sent.sent).toBe(4);
    expect(mail.sent.filter((m) => m.to[0] === 'asha.kumar@example.test')).toHaveLength(2);
    expect(mail.sent.filter((m) => m.to[0] === w.iv.user.email)).toHaveLength(2);
    expect(db.all<{ status: string }>('SELECT status FROM notifications').every((n) => n.status === 'SENT')).toBe(true);

    // Interview day, 09:40 IST: the guard approves at the gate.
    setTime(ist('09:40'));
    const today = await w.guard.agent.get('/api/security/candidates/today');
    expect(ids(today)).toEqual([w.candidateId]);
    const ap = await verify(w.guard, w.candidateId, { decision: 'APPROVED' });
    expect(ap.status, JSON.stringify(ap.body)).toBe(201);
    const visitId: string = ap.body.campusVisit.id;

    let on = await w.guard.agent.get('/api/security/visits?view=on-campus');
    expect(ids(on)).toEqual([w.candidateId]);
    let done = await w.guard.agent.get('/api/security/visits?view=done-still-on-campus');
    expect(ids(done)).toEqual([]);

    // Round 1 done; round 2 still pending → not "done" yet.
    setTime(ist('10:50'));
    await complete(w.iv, w.rounds[0]);
    done = await w.guard.agent.get('/api/security/visits?view=done-still-on-campus');
    expect(ids(done)).toEqual([]);

    // Round 2 done → "Interview done, still on campus".
    setTime(ist('11:50'));
    await complete(w.iv, w.rounds[1]);
    done = await w.guard.agent.get('/api/security/visits?view=done-still-on-campus');
    expect(ids(done)).toEqual([w.candidateId]);
    on = await w.guard.agent.get('/api/security/visits?view=on-campus');
    expect(ids(on)).toEqual([w.candidateId]);

    const T = Date.parse(db.get<{ interview_completed_at: string }>('SELECT interview_completed_at FROM candidates WHERE id = ?', [w.candidateId])!.interview_completed_at);
    expect(T).toBe(Date.parse(ist('11:50')));

    // Overstay: nothing before the 15-minute threshold, exactly one alert after it, even on repeated runs.
    await runOverstayCheck(new Date(T + 15 * MIN - 1000));
    expect((await w.guard.agent.get('/api/alerts')).body).toHaveLength(0);
    setTime(T + 15 * MIN);
    await runOverstayCheck(clock.now());
    setTime(T + 16 * MIN);
    await runOverstayCheck(clock.now());
    await runOverstayCheck(new Date(T + 17 * MIN));
    const alerts = await w.guard.agent.get('/api/alerts');
    expect(alerts.status).toBe(200);
    expect(alerts.body).toHaveLength(1);
    expect(JSON.stringify(alerts.body[0])).toContain(visitId);
    expect(audit.find({ action: 'OVERSTAY_ALERT_RAISED' })).toHaveLength(1);

    // Check-out removes the candidate from both lists and resolves the alert.
    setTime(T + 20 * MIN);
    const out = await w.guard.agent.post(`/api/security/visits/${visitId}/checkout`).send({});
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body).toMatchObject({ checkoutType: 'NORMAL', derivedState: 'CHECKED_OUT' });
    await events.flush();
    on = await w.guard.agent.get('/api/security/visits?view=on-campus');
    done = await w.guard.agent.get('/api/security/visits?view=done-still-on-campus');
    expect(ids(on)).toEqual([]);
    expect(ids(done)).toEqual([]);
    expect((await w.guard.agent.get('/api/alerts?status=open')).body).toHaveLength(0);
  });
});

describe('V2 reject path', () => {
  it('a gate rejection writes VERIFICATION_REJECTED and emails HR', async () => {
    const w = await bookedViaApi();
    await runNotificationSender(clock.now(), noJitter); // drain the booking emails
    mail.sent.length = 0;

    setTime(ist('09:40'));
    const rj = await verify(w.guard, w.candidateId, { decision: 'REJECTED', reasonCode: 'FACE_MISMATCH', reason: 'Face does not match photo' });
    expect(rj.status, JSON.stringify(rj.body)).toBe(201);
    await events.flush();

    const entries = audit.find({ action: 'VERIFICATION_REJECTED', candidateId: w.candidateId });
    expect(entries).toHaveLength(1);
    expect(entries[0].actor_user_id).toBe(w.guard.user.id);
    // Visible through the audit-log API too.
    const log = await w.hr.agent.get('/api/audit-logs').query({ action: 'VERIFICATION_REJECTED' });
    expect(log.status).toBe(200);
    expect(JSON.stringify(log.body)).toContain('VERIFICATION_REJECTED');

    expect(db.all<{ template_key: string }>("SELECT template_key FROM notifications WHERE template_key = 'GATE_REJECTED_HR'")).toHaveLength(1);
    await runNotificationSender(clock.now(), noJitter);
    const toHr = mail.sent.filter((m) => m.to[0] === w.hr.user.email);
    expect(toHr).toHaveLength(1);
    expect(toHr[0].subject).toMatch(/^Gate rejection: Asha Kumar \(Backend Engineer\)/);
    expect(toHr[0].text).toContain('Face does not match photo');

    // Rejected → never on campus.
    expect(ids(await w.guard.agent.get('/api/security/visits?view=on-campus'))).toEqual([]);
  });
});

describe('V3 retention', () => {
  it('retention_days (15) after the last round, the purge deletes photo + ID files but keeps candidate, verification and audit rows', async () => {
    const w = await bookedViaApi();
    setTime(ist('09:40'));
    const ap = await verify(w.guard, w.candidateId, { decision: 'APPROVED' });
    expect(ap.status).toBe(201);
    setTime(ist('10:50'));
    await complete(w.iv, w.rounds[0]);
    setTime(ist('11:50'));
    await complete(w.iv, w.rounds[1]);
    setTime(ist('12:00'));
    expect((await w.guard.agent.post(`/api/security/visits/${ap.body.campusVisit.id}/checkout`).send({})).status).toBe(200);
    await events.flush();

    const before = storedFiles(w.candidateId);
    expect(before.map((f) => f.kind).sort()).toEqual(['GATE_ID_PHOTO', 'GATE_LIVE_PHOTO', 'REGISTERED_ID_DOCUMENT', 'REGISTERED_PHOTO']);
    const disk = localDiskBackend();
    expect(before.every((f) => disk.exists(f.storage_key))).toBe(true);
    const auditBefore = count('SELECT COUNT(*) AS n FROM audit_log');

    // One hour short of the retention period: nothing deleted.
    setTime(w.lastRoundEnd + 15 * DAY - 60 * MIN);
    expect(await runRetentionPurge(clock.now())).toMatchObject({ counts: { files_deleted: 0 } });
    expect(storedFiles(w.candidateId).every((f) => f.purged_at === null)).toBe(true);

    setTime(w.lastRoundEnd + 15 * DAY);
    expect(await runRetentionPurge(clock.now())).toMatchObject({ status: 'SUCCESS', counts: { files_deleted: 4, purged_candidates: 1 } });
    const after = storedFiles(w.candidateId);
    expect(after).toHaveLength(4);
    expect(after.every((f) => f.purged_at !== null)).toBe(true);
    expect(after.every((f) => !disk.exists(f.storage_key))).toBe(true);

    // Rows remain.
    expect(count('SELECT COUNT(*) AS n FROM candidates WHERE id = ?', [w.candidateId])).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM verifications WHERE candidate_id = ?', [w.candidateId])).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM interview_rounds WHERE candidate_id = ?', [w.candidateId])).toBe(2);
    expect(count('SELECT COUNT(*) AS n FROM audit_log')).toBeGreaterThan(auditBefore);
    expect(audit.find({ action: 'VERIFICATION_APPROVED', candidateId: w.candidateId }).length + audit.find({ action: 'CHECK_IN', candidateId: w.candidateId }).length).toBeGreaterThan(0);
    expect(audit.find({ action: 'FILES_PURGED' })).toHaveLength(1);

    // HR still sees the candidate record through the API.
    const detail = await w.hr.agent.get(`/api/candidates/${w.candidateId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.id).toBe(w.candidateId);
  });
});

describe('V4 permissions matrix', () => {
  // One or two representative, role-exclusive endpoints per area.
  const AREAS: Record<Role, Array<[method: 'get', path: string]>> = {
    ADMIN: [
      ['get', '/api/admin/users'],
      ['get', '/api/dashboard/admin/summary'],
    ],
    HR: [
      ['get', '/api/candidates'],
      ['get', '/api/dashboard/hr/today'],
    ],
    INTERVIEWER: [['get', '/api/interviewer/rounds']],
    SECURITY: [
      ['get', '/api/security/candidates/today'],
      ['get', '/api/security/visits?view=on-campus'],
    ],
  };
  const ROLES = Object.keys(AREAS) as Role[];

  it.each(ROLES)('%s: own area 200, every other role area 403', async (role) => {
    const me = await loginAs(role);
    for (const [method, path] of AREAS[role]) {
      expect((await me.agent[method](path)).status, `${role} ${path}`).toBe(200);
    }
    for (const other of ROLES.filter((r) => r !== role)) {
      for (const [method, path] of AREAS[other]) {
        const res = await me.agent[method](path);
        expect(res.status, `${role} → ${other} area ${path}`).toBe(403);
        // M4 uses its spec's FORBIDDEN_ROLE code (spec 04 §errors); everyone else FORBIDDEN.
        expect(res.body.error.code).toBe(other === 'INTERVIEWER' ? 'FORBIDDEN_ROLE' : 'FORBIDDEN');
      }
    }
  });

  it('anonymous: 401 everywhere', async () => {
    for (const role of ROLES) {
      for (const [method, path] of AREAS[role]) {
        expect((await anonymous()[method](path)).status, path).toBe(401);
      }
    }
  });
});
