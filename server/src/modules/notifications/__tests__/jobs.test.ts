import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { audit, clock, db, events, fixtures, localDiskBackend, storage } from '../../../core';
import { createTestApp, loginAs, setupTestDb } from '../../../core/testing';
import { MemoryEmailSender, setEmailSender } from '../email/sender';
import { runOverstayCheck } from '../jobs/overstay';
import { runRetentionPurge } from '../jobs/purge';
import { acquireLock, lastRun, runJob } from '../jobs/runner';
import { runEventDispatcher } from '../jobs/dispatcher';
import { runNotificationSender } from '../outbox';
import { isPurgeDue, lastScheduledPurgeAt } from '../scheduler';
import { bookedScenario, setSetting } from './helpers';

setupTestDb();

let mail: MemoryEmailSender;
beforeEach(() => {
  clock.set('2026-12-14T03:00:00.000Z');
  createTestApp();
  mail = new MemoryEmailSender();
  setEmailSender(mail);
});
afterEach(() => setEmailSender(null));

const MIN = 60_000;
const DAY = 86_400_000;
const at = (base: number, ms: number) => new Date(base + ms);
const alerts = () => db.all<{ id: string; campus_visit_id: string; resolved_at: string | null; acknowledged_at: string | null }>('SELECT * FROM in_app_alerts');

/** Candidate checked in, single round completed at T (returned). */
function completedOnCampus(opts: { checkInBeforeMs?: number } = {}) {
  const s = bookedScenario('2026-12-14T03:30:00.000Z');
  const guard = fixtures.createUser({ role: 'SECURITY' });
  clock.set(new Date(Date.parse('2026-12-14T03:30:00.000Z') - (opts.checkInBeforeMs ?? 20 * MIN)));
  const v = fixtures.recordVerification({ candidateId: s.candidate.id, guardId: guard.id, decision: 'APPROVED' });
  clock.set('2026-12-14T04:15:00.000Z');
  fixtures.completeRound({ roundId: s.roundId, by: s.interviewer.id, result: 'PASS' });
  const T = Date.parse(db.get<{ interview_completed_at: string }>('SELECT interview_completed_at FROM candidates WHERE id = ?', [s.candidate.id])!.interview_completed_at);
  return { ...s, guard, visitId: v.visitId!, verificationId: v.verificationId, T };
}

describe('overstay checker (T6.5)', () => {
  it('no alert at T+14:59, exactly one at T+15:00 with flag + audit; later runs add nothing (AC10, AC11)', async () => {
    const c = completedOnCampus();
    await runOverstayCheck(at(c.T, 15 * MIN - 1000));
    expect(alerts()).toHaveLength(0);
    const r = await runOverstayCheck(at(c.T, 15 * MIN));
    expect(r).toMatchObject({ skipped: false, status: 'SUCCESS', counts: { alerted: 1 } });
    expect(alerts()).toHaveLength(1);
    expect(db.get<{ overstay_alert_sent_at: string }>('SELECT overstay_alert_sent_at FROM campus_visits WHERE id = ?', [c.visitId])!.overstay_alert_sent_at).toBe(
      at(c.T, 15 * MIN).toISOString(),
    );
    expect(audit.find({ action: 'OVERSTAY_ALERT_RAISED' })).toHaveLength(1);
    for (const m of [16, 30, 120]) await runOverstayCheck(at(c.T, m * MIN));
    expect(alerts()).toHaveLength(1);
    expect(audit.find({ action: 'OVERSTAY_ALERT_RAISED' })).toHaveLength(1);
    expect(lastRun('overstay')!.status).toBe('SUCCESS');
  });

  it('check-out before the threshold → never alerted; check-out after → alert resolved (AC12)', async () => {
    const c = completedOnCampus();
    clock.set(at(c.T, 10 * MIN));
    fixtures.checkOutVisit({ visitId: c.visitId, by: c.guard.id });
    await runOverstayCheck(at(c.T, 60 * MIN));
    expect(alerts()).toHaveLength(0);

    const c2 = completedOnCampus();
    await runOverstayCheck(at(c2.T, 15 * MIN));
    expect(alerts()).toHaveLength(1);
    const { agent } = await loginAs('SECURITY');
    expect((await agent.get('/api/alerts?status=open')).body).toHaveLength(1);
    clock.set(at(c2.T, 20 * MIN));
    fixtures.checkOutVisit({ visitId: c2.visitId, by: c2.guard.id });
    events.emit('visit.checked_out', { campus_visit_id: c2.visitId, candidate_id: c2.candidate.id, checked_out_at: clock.nowIso(), guard_user_id: c2.guard.id, checkout_type: 'NORMAL' });
    await events.flush();
    expect(alerts()[0].resolved_at).not.toBeNull();
    expect((await agent.get('/api/alerts?status=open')).body).toHaveLength(0);
    expect(audit.find({ action: 'ALERT_RESOLVED' })).toHaveLength(1);
  });

  it('the job self-heals alerts of visits checked out without an event', async () => {
    const c = completedOnCampus();
    await runOverstayCheck(at(c.T, 15 * MIN));
    clock.set(at(c.T, 16 * MIN));
    fixtures.checkOutVisit({ visitId: c.visitId, by: c.guard.id });
    await runOverstayCheck(at(c.T, 17 * MIN));
    expect(alerts()[0].resolved_at).not.toBeNull();
  });

  it('a lower threshold applies on the next run, no restart (AC13)', async () => {
    const c = completedOnCampus();
    setSetting('overstay_threshold_minutes', 5);
    await runOverstayCheck(at(c.T, 4 * MIN));
    expect(alerts()).toHaveLength(0);
    await runOverstayCheck(at(c.T, 5 * MIN));
    expect(alerts()).toHaveLength(1);
  });

  it('two concurrent runs raise one alert in total (AC14)', async () => {
    const c = completedOnCampus();
    const results = await Promise.all([runOverstayCheck(at(c.T, 15 * MIN)), runOverstayCheck(at(c.T, 15 * MIN))]);
    expect(alerts()).toHaveLength(1);
    expect(results.some((r) => !r.skipped)).toBe(true);
  });

  it('a held lock makes another runner skip', async () => {
    const now = clock.now();
    expect(acquireLock('overstay', now, 120_000, 'other-instance')).toBe('other-instance');
    expect(await runOverstayCheck(now)).toEqual({ skipped: true, reason: 'LOCKED' });
    // Expired lease → taken over.
    expect((await runOverstayCheck(at(now.getTime(), 121_000))).skipped).toBe(false);
  });

  it('rejected mid-way (FAIL in round 1 of 2) still on campus → alert at completed_at + 15 (AC15)', async () => {
    const s = bookedScenario('2026-12-14T03:30:00.000Z');
    const slot2 = fixtures.createSlot({ interviewerId: s.interviewer.id, startAt: '2026-12-14T06:00:00.000Z' });
    const r2 = fixtures.bookRound({ candidateId: s.candidate.id, slotId: slot2.id, bookedBy: s.hr.id });
    const guard = fixtures.createUser({ role: 'SECURITY' });
    clock.set('2026-12-14T03:10:00.000Z');
    fixtures.recordVerification({ candidateId: s.candidate.id, guardId: guard.id, decision: 'APPROVED' });
    clock.set('2026-12-14T04:15:00.000Z');
    db.transaction(() => {
      fixtures.completeRound({ roundId: s.roundId, by: s.interviewer.id, result: 'FAIL' });
      fixtures.cancelRound({ roundId: r2.id, by: s.interviewer.id, code: 'AUTO_AFTER_FAIL' });
    });
    const T = Date.parse(db.get<{ interview_completed_at: string }>('SELECT interview_completed_at FROM candidates WHERE id = ?', [s.candidate.id])!.interview_completed_at);
    await runOverstayCheck(at(T, 14 * MIN));
    expect(alerts()).toHaveLength(0);
    await runOverstayCheck(at(T, 15 * MIN));
    expect(alerts()).toHaveLength(1);
  });

  it('anchor is max(completed_at, check-in): a late check-in gets the full grace period', async () => {
    const s = bookedScenario('2026-12-14T03:30:00.000Z');
    const guard = fixtures.createUser({ role: 'SECURITY' });
    clock.set('2026-12-14T04:15:00.000Z');
    fixtures.completeRound({ roundId: s.roundId, by: s.interviewer.id, result: 'PASS' });
    clock.set('2026-12-14T05:00:00.000Z');
    fixtures.recordVerification({ candidateId: s.candidate.id, guardId: guard.id, decision: 'APPROVED' });
    await runOverstayCheck(new Date('2026-12-14T05:14:00.000Z'));
    expect(alerts()).toHaveLength(0);
    await runOverstayCheck(new Date('2026-12-14T05:15:00.000Z'));
    expect(alerts()).toHaveLength(1);
  });

  it('overstay email only when enabled, one per security recipient (AC16)', async () => {
    const c = completedOnCampus();
    const sec2 = fixtures.createUser({ role: 'SECURITY' });
    await runOverstayCheck(at(c.T, 15 * MIN));
    await runNotificationSender(at(c.T, 15 * MIN));
    expect(mail.sent).toHaveLength(0);

    const c2 = completedOnCampus();
    setSetting('overstay_email_enabled', 1);
    await runOverstayCheck(at(c2.T, 15 * MIN));
    await runNotificationSender(at(c2.T, 15 * MIN));
    const to = mail.sent.map((m) => m.to[0]).sort();
    expect(to).toEqual([c.guard.email, c2.guard.email, sec2.email].sort());
    expect(mail.sent[0].subject).toBe(`Still on campus: ${c2.candidate.full_name}, 15 min after interview`);
    // Again: no duplicates.
    await runOverstayCheck(at(c2.T, 30 * MIN));
    expect(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM notifications WHERE template_key = 'OVERSTAY_SECURITY'`)!.n).toBe(3);
  });

  it('security_alert_email overrides the recipient list', async () => {
    setSetting('overstay_email_enabled', 1);
    setSetting('security_alert_email', 'gate-desk@corp.example');
    const c = completedOnCampus();
    await runOverstayCheck(at(c.T, 15 * MIN));
    await runNotificationSender(at(c.T, 15 * MIN));
    expect(mail.sent.map((m) => m.to[0])).toEqual(['gate-desk@corp.example']);
  });

  it('after 3 h of downtime the first run alerts every overdue visit once (AC24)', async () => {
    const a = completedOnCampus();
    const b = completedOnCampus();
    await runOverstayCheck(at(Math.max(a.T, b.T), 3 * 60 * MIN));
    expect(alerts()).toHaveLength(2);
    await runOverstayCheck(at(Math.max(a.T, b.T), 3 * 60 * MIN + MIN));
    expect(alerts()).toHaveLength(2);
  });
});

describe('alerts API (T6.6, AC17)', () => {
  it('SECURITY lists, counts and acknowledges (idempotent, audited); HR/INTERVIEWER get 403', async () => {
    const c = completedOnCampus();
    await runOverstayCheck(at(c.T, 15 * MIN));
    clock.set(at(c.T, 17 * MIN));
    const { agent, user } = await loginAs('SECURITY');
    const list = await agent.get('/api/alerts?audience=SECURITY&unacknowledged=true');
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ type: 'OVERSTAY', visitId: c.visitId, candidateName: c.candidate.full_name, minutesSinceCompletion: 17, open: true });
    expect(JSON.stringify(list.body)).not.toMatch(/file|photo/i);
    expect((await agent.get('/api/alerts/count')).body.count).toBe(1);

    const id = list.body[0].id;
    const ack = await agent.post(`/api/alerts/${id}/ack`);
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({ acknowledgedBy: user.id, open: false });
    expect((await agent.post(`/api/alerts/${id}/acknowledge`)).status).toBe(200);
    expect(audit.find({ action: 'ALERT_ACKNOWLEDGED' })).toHaveLength(1);
    expect((await agent.get('/api/alerts/count')).body.count).toBe(0);
    expect((await agent.get('/api/alerts?status=open')).body).toHaveLength(0);
    expect((await agent.get('/api/alerts?status=all')).body).toHaveLength(1);
    // Acknowledging does not clear the overstay flag.
    expect(db.get<{ overstay_alert_sent_at: string | null }>('SELECT overstay_alert_sent_at FROM campus_visits WHERE id = ?', [c.visitId])!.overstay_alert_sent_at).not.toBeNull();

    for (const role of ['HR', 'INTERVIEWER'] as const) {
      const other = await loginAs(role);
      expect((await other.agent.get('/api/alerts')).status).toBe(403);
      expect((await other.agent.get('/api/alerts/count')).status).toBe(403);
      expect((await other.agent.post(`/api/alerts/${id}/ack`)).status).toBe(403);
    }
    const admin = await loginAs('ADMIN');
    expect((await admin.agent.get('/api/alerts?status=all')).status).toBe(200);
    expect((await admin.agent.post(`/api/alerts/${id}/ack`)).status).toBe(403);
    expect((await agent.post('/api/alerts/00000000-0000-4000-8000-000000000000/ack')).status).toBe(404);
  });

  it('since= returns only newer alerts', async () => {
    const a = completedOnCampus();
    await runOverstayCheck(at(a.T, 15 * MIN));
    const cursor = alerts()[0] && db.get<{ created_at: string }>('SELECT created_at FROM in_app_alerts')!.created_at;
    const { agent } = await loginAs('SECURITY');
    expect((await agent.get('/api/alerts').query({ since: cursor })).body).toHaveLength(0);
  });
});

describe('retention purge (T6.7, V3)', () => {
  /** Candidate with 2 rounds (last ending at D) and one APPROVED + one REJECTED verification. */
  function retentionScenario() {
    const s = bookedScenario('2026-12-14T03:30:00.000Z');
    const guard = fixtures.createUser({ role: 'SECURITY' });
    clock.set('2026-12-14T03:00:00.000Z');
    fixtures.recordVerification({ candidateId: s.candidate.id, guardId: guard.id, decision: 'REJECTED', reasonCode: 'FACE_MISMATCH', reason: 'Blurry' });
    clock.set('2026-12-14T03:20:00.000Z');
    const ok = fixtures.recordVerification({ candidateId: s.candidate.id, guardId: guard.id, decision: 'APPROVED' });
    clock.set('2026-12-14T04:20:00.000Z');
    fixtures.completeRound({ roundId: s.roundId, by: s.interviewer.id, result: 'PASS' });
    const slot2 = fixtures.createSlot({ interviewerId: s.interviewer.id, startAt: '2026-12-14T05:00:00.000Z' });
    const r2 = fixtures.bookRound({ candidateId: s.candidate.id, slotId: slot2.id, bookedBy: s.hr.id });
    clock.set('2026-12-14T05:50:00.000Z');
    fixtures.completeRound({ roundId: r2.id, by: s.interviewer.id, result: 'PASS' });
    fixtures.checkOutVisit({ visitId: ok.visitId!, by: guard.id });
    const D = Date.parse(slot2.end_at); // last round end (05:45Z)
    return { ...s, guard, D };
  }

  const files = (cid: string) => db.all<{ id: string; kind: string; purged_at: string | null; storage_key: string }>('SELECT * FROM stored_files WHERE candidate_id = ?', [cid]);

  it('D+14d23h deletes nothing; D+15d deletes all 6 files, keeps every row, writes FILES_PURGED (AC18, V3)', async () => {
    const c = retentionScenario();
    expect(files(c.candidate.id)).toHaveLength(6);
    const auditBefore = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')!.n;

    clock.set(at(c.D, 14 * DAY + 23 * 60 * MIN));
    const r1 = await runRetentionPurge(clock.now());
    expect(r1).toMatchObject({ status: 'SUCCESS', counts: { files_deleted: 0 } });
    expect(files(c.candidate.id).every((f) => f.purged_at === null)).toBe(true);

    clock.set(at(c.D, 15 * DAY));
    const r2 = await runRetentionPurge(clock.now());
    expect(r2).toMatchObject({ status: 'SUCCESS', counts: { files_deleted: 6, purged_candidates: 1 } });
    const fs = files(c.candidate.id);
    expect(fs).toHaveLength(6);
    expect(fs.every((f) => f.purged_at !== null)).toBe(true);
    const disk = localDiskBackend();
    expect(fs.every((f) => !disk.exists(f.storage_key))).toBe(true);
    expect(db.get<{ files_purged_at: string | null }>('SELECT files_purged_at FROM candidates WHERE id = ?', [c.candidate.id])!.files_purged_at).not.toBeNull();
    const vs = db.all<{ files_purged_at: string | null; decision: string; reason: string | null; decided_at: string }>('SELECT * FROM verifications WHERE candidate_id = ?', [c.candidate.id]);
    expect(vs).toHaveLength(2);
    expect(vs.every((v) => v.files_purged_at !== null)).toBe(true);
    expect(vs.find((v) => v.decision === 'REJECTED')!.reason).toBe('Blurry');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM interview_rounds WHERE candidate_id = ?', [c.candidate.id])!.n).toBe(2);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM campus_visits WHERE candidate_id = ?', [c.candidate.id])!.n).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')!.n).toBeGreaterThan(auditBefore);
    const purged = audit.find({ action: 'FILES_PURGED' });
    expect(purged).toHaveLength(1);
    expect(purged[0].details).toMatchObject({ filesDeleted: 6, retentionDays: 15 });
    // Reading a purged file → 410 (AC23).
    expect(() => storage.read(fs[0].id)).toThrow();

    // AC19: a second run deletes nothing and writes no audit rows.
    const n = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')!.n;
    const r3 = await runRetentionPurge(at(c.D, 16 * DAY));
    expect(r3).toMatchObject({ status: 'SUCCESS', counts: { files_deleted: 0, eligible: 0 } });
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log')!.n).toBe(n);
  });

  it('a future SCHEDULED round blocks the purge (AC20)', async () => {
    const c = retentionScenario();
    const later = fixtures.createSlot({ interviewerId: c.interviewer.id, startAt: new Date(c.D + 20 * DAY).toISOString() });
    fixtures.bookRound({ candidateId: c.candidate.id, slotId: later.id, bookedBy: c.hr.id });
    const r = await runRetentionPurge(at(c.D, 16 * DAY));
    expect(r).toMatchObject({ counts: { files_deleted: 0 } });
  });

  it('a storage failure leaves that candidate unmarked, others purged, job PARTIAL; next run fixes it (AC21)', async () => {
    const a = retentionScenario();
    const b = retentionScenario();
    const disk = localDiskBackend();
    const badKey = files(a.candidate.id).find((f) => f.kind === 'GATE_LIVE_PHOTO')!.storage_key;
    storage.setBackend({ ...disk, delete: (k) => (k === badKey ? (() => { throw new Error('disk busy'); })() : disk.delete(k)) });
    const D = Math.max(a.D, b.D);
    const r = await runRetentionPurge(at(D, 15 * DAY));
    expect(r).toMatchObject({ status: 'PARTIAL' });
    expect(db.get<{ files_purged_at: string | null }>('SELECT files_purged_at FROM candidates WHERE id = ?', [a.candidate.id])!.files_purged_at).toBeNull();
    expect(db.get<{ files_purged_at: string | null }>('SELECT files_purged_at FROM candidates WHERE id = ?', [b.candidate.id])!.files_purged_at).not.toBeNull();
    expect(audit.find({ action: 'PURGE_FILE_FAILED' })).toHaveLength(1);
    expect(lastRun('purge')!.status).toBe('PARTIAL');

    storage.resetBackend();
    const r2 = await runRetentionPurge(at(D, 15 * DAY + MIN));
    expect(r2).toMatchObject({ status: 'SUCCESS', counts: { purged_candidates: 1 } });
    expect(files(a.candidate.id).every((f) => f.purged_at !== null)).toBe(true);
    expect(db.get<{ files_purged_at: string | null }>('SELECT files_purged_at FROM candidates WHERE id = ?', [a.candidate.id])!.files_purged_at).not.toBeNull();
  });

  it('retention_days = 30: nothing at D+15, everything at D+30 (AC22)', async () => {
    setSetting('retention_days', 30);
    const c = retentionScenario();
    expect((await runRetentionPurge(at(c.D, 15 * DAY))).skipped === false && files(c.candidate.id).every((f) => !f.purged_at)).toBe(true);
    await runRetentionPurge(at(c.D, 30 * DAY));
    expect(files(c.candidate.id).every((f) => f.purged_at)).toBe(true);
  });

  it('never purges a candidate with an open visit, nor one with no rounds and no verifications', async () => {
    const hr = fixtures.createUser({ role: 'HR' });
    const lonely = fixtures.createCandidate({ createdBy: hr.id });
    const s = bookedScenario('2026-12-14T03:30:00.000Z');
    const guard = fixtures.createUser({ role: 'SECURITY' });
    fixtures.recordVerification({ candidateId: s.candidate.id, guardId: guard.id, decision: 'APPROVED' });
    fixtures.completeRound({ roundId: s.roundId, by: s.interviewer.id });
    await runRetentionPurge(at(Date.now(), 400 * DAY));
    expect(files(lonely.id).every((f) => !f.purged_at)).toBe(true);
    expect(files(s.candidate.id).every((f) => !f.purged_at)).toBe(true);
  });
});

describe('job infrastructure (T6.8)', () => {
  it('a throwing job body is recorded FAILED with a JOB_RUN_FAILED audit row', async () => {
    const r = await runJob('purge', () => {
      throw new Error('kaboom');
    });
    expect(r).toMatchObject({ skipped: false, status: 'FAILED', error: 'kaboom' });
    expect(lastRun('purge')!.status).toBe('FAILED');
    expect(audit.find({ action: 'JOB_RUN_FAILED' })).toHaveLength(1);
    // The lock was released.
    expect(db.get('SELECT 1 FROM job_locks WHERE job_name = ?', ['purge'])).toBeUndefined();
  });

  it('dispatcher re-delivers FAILED events and audits exhausted ones', async () => {
    const s = bookedScenario();
    // Event published while M6 is not subscribed (e.g. crashed before delivery) stays PENDING.
    events.clearHandlers();
    events.emit('round.booked', {
      round_id: s.roundId,
      round_number: 1,
      candidate: { candidate_id: s.candidate.id, name: 'A', email: s.candidateEmail, position: 'P' },
      slot: { slot_id: s.slot.id, interviewer_user_id: s.interviewer.id, interviewer_name: 'I', interviewer_email: s.interviewer.email, start_at: s.slot.start_at, end_at: s.slot.end_at },
    });
    await events.flush();
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications')!.n).toBe(0);
    createTestApp();
    await runEventDispatcher(clock.now());
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM notifications')!.n).toBe(2);
    expect(db.get<{ status: string }>('SELECT status FROM domain_events')!.status).toBe('DISPATCHED');

    db.run(`INSERT INTO domain_events (id, type, payload, occurred_at, status, attempts, last_error) VALUES ('e-dead', 'round.booked', '{}', ?, 'FAILED', 8, 'template bug')`, [clock.nowIso()]);
    await runEventDispatcher(clock.now());
    await runEventDispatcher(clock.now());
    expect(audit.find({ action: 'EVENT_DISPATCH_FAILED' })).toHaveLength(1);
  });

  it('purge schedule: daily at purge_run_time_local in campus tz, catch-up when the last success is > 24 h old (AC24)', () => {
    const tz = 'Asia/Kolkata';
    // 02:00 IST = 20:30Z the previous day.
    expect(lastScheduledPurgeAt(new Date('2026-12-14T21:00:00.000Z'), '02:00', tz).toISOString()).toBe('2026-12-14T20:30:00.000Z');
    expect(lastScheduledPurgeAt(new Date('2026-12-14T20:00:00.000Z'), '02:00', tz).toISOString()).toBe('2026-12-13T20:30:00.000Z');
    expect(isPurgeDue(new Date('2026-12-14T21:00:00.000Z'), null, '02:00', tz)).toBe(true);
    expect(isPurgeDue(new Date('2026-12-14T21:00:00.000Z'), '2026-12-14T20:31:00.000Z', '02:00', tz)).toBe(false);
    expect(isPurgeDue(new Date('2026-12-14T21:00:00.000Z'), '2026-12-14T10:00:00.000Z', '02:00', tz)).toBe(true);
    expect(isPurgeDue(new Date('2026-12-14T20:00:00.000Z'), '2026-12-13T20:30:00.000Z', '02:00', tz)).toBe(false);
    expect(isPurgeDue(new Date('2026-12-16T20:00:00.000Z'), '2026-12-13T20:30:00.000Z', '02:00', tz)).toBe(true);
  });

  it('ADMIN can trigger a job run and read job history (dev endpoint)', async () => {
    const { agent } = await loginAs('ADMIN');
    const r = await agent.post('/api/admin/jobs/purge/run');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ job: 'purge', skipped: false, status: 'SUCCESS' });
    const h = await agent.get('/api/admin/jobs');
    expect(h.status).toBe(200);
    expect(h.body.runs[0]).toMatchObject({ job_name: 'purge', status: 'SUCCESS' });
    expect((await agent.post('/api/admin/jobs/nope/run')).status).toBe(404);
    const hr = await loginAs('HR');
    expect((await hr.agent.post('/api/admin/jobs/purge/run')).status).toBe(403);
  });

  it('HR dev outbox lists rendered emails', async () => {
    const s = bookedScenario();
    events.emit('round.booked', {
      round_id: s.roundId,
      round_number: 1,
      candidate: { candidate_id: s.candidate.id, name: 'Asha', email: s.candidateEmail, position: 'P' },
      slot: { slot_id: s.slot.id, interviewer_user_id: s.interviewer.id, interviewer_name: 'I', interviewer_email: s.interviewer.email, start_at: s.slot.start_at, end_at: s.slot.end_at },
    });
    await events.flush();
    const { agent } = await loginAs('HR');
    const list = await agent.get('/api/notifications/outbox');
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(2);
    const one = await agent.get(`/api/notifications/outbox/${list.body[0].id}`);
    expect(one.body.text).toContain('Tue 15 Dec 2026, 10:30–11:15 IST');
    const admin = await loginAs('ADMIN');
    expect((await admin.agent.get('/api/notifications/outbox')).status).toBe(403);
  });
});
