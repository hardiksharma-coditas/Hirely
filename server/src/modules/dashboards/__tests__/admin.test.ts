import { beforeEach, describe, expect, it } from 'vitest';
import { audit, clock, db } from '../../../core';
import { anonymous, createTestApp, fixtures, loginAs, setupTestDb } from '../../../core/testing';

setupTestDb();

const NOW = '2026-12-14T05:00:00.000Z';
const at = (hhmmUtc: string) => `2026-12-14T${hhmmUtc}:00.000Z`;

beforeEach(() => {
  clock.set(NOW);
  createTestApp();
});

describe('Admin dashboard summary (AC 6–9)', () => {
  it('counts users by role and active flag, lists the 5 newest, and reflects deactivation', async () => {
    const admin = fixtures.createUser({ role: 'ADMIN', name: 'Ada Admin' });
    for (let i = 0; i < 3; i++) fixtures.createUser({ role: 'HR' });
    const iv = fixtures.createUser({ role: 'INTERVIEWER' });
    fixtures.createUser({ role: 'SECURITY', active: false });
    const { agent } = await loginAs(admin);
    let res = await agent.get('/api/dashboard/admin/summary');
    expect(res.status).toBe(200);
    expect(res.body.users.by_role).toEqual({
      ADMIN: { active: 1, inactive: 0 },
      HR: { active: 3, inactive: 0 },
      INTERVIEWER: { active: 1, inactive: 0 },
      SECURITY: { active: 0, inactive: 1 },
    });
    expect(res.body.users.total_active).toBe(5);
    expect(res.body.users.total_inactive).toBe(1);
    expect(res.body.users.recent).toHaveLength(5);

    db.run('UPDATE users SET active = 0 WHERE id = ?', [iv.id]);
    res = await agent.get('/api/dashboard/admin/summary');
    expect(res.body.users.by_role.INTERVIEWER).toEqual({ active: 0, inactive: 1 });
  });

  it('shows the settings summary with the last editor', async () => {
    const admin = fixtures.createUser({ role: 'ADMIN', name: 'Ada Admin' });
    db.run(`UPDATE settings SET overstay_threshold_minutes = 20, email_sender_address = 'noreply@example.test', updated_by = ? WHERE id = 1`, [admin.id]);
    const { agent } = await loginAs(admin);
    const res = await agent.get('/api/dashboard/admin/summary');
    expect(res.body.settings).toMatchObject({
      overstay_threshold_minutes: 20,
      retention_days: 15,
      email_sender: 'noreply@example.test',
      timezone: 'Asia/Kolkata',
      updated_by: { id: admin.id, name: 'Ada Admin' },
    });
  });

  it('computes ops counts from the same rules as the M5 lists, with no candidate PII', async () => {
    const hr = fixtures.createUser({ role: 'HR' });
    const guard = fixtures.createUser({ role: 'SECURITY' });
    const iv = fixtures.createUser({ role: 'INTERVIEWER' });
    const mk = (name: string, hhmm: string) => {
      const c = fixtures.createCandidate({ createdBy: hr.id, name, email: `${name.toLowerCase().replace(/\s/g, '')}@pii.test` });
      const s = fixtures.createSlot({ interviewerId: iv.id, startAt: at(hhmm), durationMinutes: 30 });
      const r = fixtures.bookRound({ candidateId: c.id, slotId: s.id, bookedBy: hr.id });
      return { c, r };
    };
    const a = mk('Secret Alpha', '01:00'); // on campus, done, overstay alerted
    const b = mk('Secret Bravo', '02:00'); // on campus, interviewing
    const c = mk('Secret Charlie', '03:00'); // rejected at gate
    mk('Secret Delta', '09:00'); // scheduled later today
    const va = fixtures.recordVerification({ candidateId: a.c.id, guardId: guard.id, decision: 'APPROVED', at: at('00:50') });
    fixtures.completeRound({ roundId: a.r.id, by: iv.id, result: 'PASS', at: at('01:30') });
    db.run('UPDATE campus_visits SET overstay_alert_sent_at = ? WHERE id = ?', [at('01:50'), va.visitId]);
    fixtures.recordVerification({ candidateId: b.c.id, guardId: guard.id, decision: 'APPROVED', at: at('01:55') });
    fixtures.recordVerification({ candidateId: c.c.id, guardId: guard.id, decision: 'REJECTED', at: at('02:55') });
    // An older rejection within 7 days.
    const old = fixtures.createCandidate({ createdBy: hr.id, name: 'Secret Echo' });
    fixtures.recordVerification({ candidateId: old.id, guardId: guard.id, decision: 'REJECTED', at: '2026-12-10T05:00:00.000Z' });

    const { agent } = await loginAs('ADMIN');
    const res = await agent.get('/api/dashboard/admin/summary');
    expect(res.status).toBe(200);
    expect(res.body.ops).toMatchObject({
      rounds_today: 4,
      candidates_today: 4,
      on_campus_now: 2,
      done_still_on_campus: 1,
      overstay_alerted_open: 1,
      gate_rejections_today: 1,
      gate_rejections_7d: 2,
      last_purge_run_at: null,
      last_purge_stale: true,
    });
    const body = JSON.stringify(res.body);
    expect(body).not.toMatch(/Secret|pii\.test/);
  });

  it('reports the last retention purge and turns stale after 26 h', async () => {
    audit.log({ action: 'RETENTION_PURGE_RUN', entityType: 'Job', details: { files_deleted: 14 } });
    const { agent } = await loginAs('ADMIN');
    let res = await agent.get('/api/dashboard/admin/summary');
    expect(res.body.ops).toMatchObject({ last_purge_run_at: NOW, last_purge_files_deleted: 14, last_purge_stale: false });
    clock.advance(27 * 3_600_000);
    const later = await loginAs('ADMIN'); // sessions expire after 12 h
    res = await later.agent.get('/api/dashboard/admin/summary');
    expect(res.body.ops.last_purge_stale).toBe(true);
  });

  it('prefers a newer JobRun record', async () => {
    audit.log({ action: 'RETENTION_PURGE_RUN', entityType: 'Job', details: { files_deleted: 1 } });
    clock.advance(60_000);
    db.run(
      `INSERT INTO job_runs (id, job_name, started_at, finished_at, status, counts) VALUES ('jr1', 'retention_purge', ?, ?, 'SUCCESS', ?)`,
      [clock.nowIso(), clock.nowIso(), JSON.stringify({ files_deleted: 7 })],
    );
    const { agent } = await loginAs('ADMIN');
    const res = await agent.get('/api/dashboard/admin/summary');
    expect(res.body.ops.last_purge_files_deleted).toBe(7);
  });

  it.each(['HR', 'INTERVIEWER', 'SECURITY'] as const)('%s gets 403', async (role) => {
    const { agent } = await loginAs(role);
    expect((await agent.get('/api/dashboard/admin/summary')).status).toBe(403);
  });

  it('anonymous gets 401', async () => {
    expect((await anonymous().get('/api/dashboard/admin/summary')).status).toBe(401);
  });
});
