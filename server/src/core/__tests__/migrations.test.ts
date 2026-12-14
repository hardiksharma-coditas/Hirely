import { describe, expect, it } from 'vitest';
import { clock, db, fixtures, getDb, isConstraintError, listMigrations, runMigrations } from '..';
import { setupTestDb } from '../testing';

setupTestDb();

const tables = () => db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((t) => t.name);

describe('migrations', () => {
  it('creates every core table and the settings row with defaults', () => {
    const t = tables();
    for (const name of [
      'schema_migrations', 'users', 'sessions', 'settings', 'candidates', 'consents', 'stored_files', 'slots',
      'interview_rounds', 'verifications', 'campus_visits', 'audit_log', 'domain_events', 'processed_events',
      'notifications', 'in_app_alerts', 'job_locks', 'job_runs', 'idempotency_keys',
    ]) expect(t).toContain(name);
    const s = db.get<{ overstay_threshold_minutes: number; retention_days: number; email_sender_name: string; email_sender_address: string | null }>('SELECT * FROM settings WHERE id = 1')!;
    expect(s).toMatchObject({ overstay_threshold_minutes: 15, retention_days: 15, email_sender_name: 'Campus Interviews', email_sender_address: null });
  });

  it('is idempotent and migration numbers are unique', () => {
    expect(runMigrations(getDb())).toEqual([]);
    const versions = listMigrations().map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
  });
});

describe('schema constraints', () => {
  const setup = () => {
    const hr = fixtures.createUser({ role: 'HR' });
    const iv = fixtures.createUser({ role: 'INTERVIEWER' });
    const guard = fixtures.createUser({ role: 'SECURITY' });
    return { hr, iv, guard };
  };
  const at = (h: number, m = 0) => new Date(Date.UTC(2027, 0, 5, h, m)).toISOString();

  it('rejects overlapping non-cancelled slots per interviewer; allows back-to-back, cancelled overlap and other interviewers', () => {
    const { iv, hr } = setup();
    const other = fixtures.createUser({ role: 'INTERVIEWER' });
    const s1 = fixtures.createSlot({ interviewerId: iv.id, startAt: at(10), endAt: at(11) });
    let err: unknown;
    try { fixtures.createSlot({ interviewerId: iv.id, startAt: at(10, 30), endAt: at(11, 30) }); } catch (e) { err = e; }
    expect(isConstraintError(err, 'SLOT_OVERLAP')).toBe(true);
    expect(() => fixtures.createSlot({ interviewerId: iv.id, startAt: at(11), endAt: at(12) })).not.toThrow();
    expect(() => fixtures.createSlot({ interviewerId: other.id, startAt: at(10), endAt: at(11) })).not.toThrow();
    fixtures.cancelSlot(s1.id, hr.id);
    expect(() => fixtures.createSlot({ interviewerId: iv.id, startAt: at(10, 15), endAt: at(10, 45) })).not.toThrow();
  });

  it('enforces round checks and uniqueness', () => {
    const { hr, iv } = setup();
    const c = fixtures.createCandidate({ createdBy: hr.id, withFiles: false });
    const s = fixtures.createSlot({ interviewerId: iv.id, startAt: at(10) });
    const r = fixtures.bookRound({ candidateId: c.id, slotId: s.id, bookedBy: hr.id });
    // result on a SCHEDULED round
    expect(() => db.run(`UPDATE interview_rounds SET result = 'PASS' WHERE id = ?`, [r.id])).toThrow(/constraint/i);
    // COMPLETED without completed_at
    expect(() => db.run(`UPDATE interview_rounds SET status = 'COMPLETED' WHERE id = ?`, [r.id])).toThrow(/constraint/i);
    // second live round on the same slot
    const c2 = fixtures.createCandidate({ createdBy: hr.id, withFiles: false });
    expect(() => fixtures.bookRound({ candidateId: c2.id, slotId: s.id, bookedBy: hr.id })).toThrow(/UNIQUE/);
    // same round number twice
    const s2 = fixtures.createSlot({ interviewerId: iv.id, startAt: at(12) });
    expect(() => fixtures.bookRound({ candidateId: c.id, slotId: s2.id, bookedBy: hr.id, roundNumber: 1 })).toThrow(/UNIQUE/);
  });

  it('allows one open visit per candidate and only via an APPROVED verification', () => {
    const { hr, guard } = setup();
    const c = fixtures.createCandidate({ createdBy: hr.id, withFiles: false });
    const rej = fixtures.recordVerification({ candidateId: c.id, guardId: guard.id, decision: 'REJECTED', withFiles: false });
    const now = clock.nowIso();
    expect(() =>
      db.run(`INSERT INTO campus_visits (id, candidate_id, verification_id, checked_in_at, checked_in_by, created_at, updated_at) VALUES ('v1', ?, ?, ?, ?, ?, ?)`, [c.id, rej.verificationId, now, guard.id, now, now]),
    ).toThrow(/VISIT_REQUIRES_APPROVED_VERIFICATION/);
    fixtures.recordVerification({ candidateId: c.id, guardId: guard.id, decision: 'APPROVED', withFiles: false });
    expect(() => fixtures.recordVerification({ candidateId: c.id, guardId: guard.id, decision: 'APPROVED', withFiles: false })).toThrow(/UNIQUE/);
  });

  it('audit_log is append-only', () => {
    db.run(`INSERT INTO audit_log (id, occurred_at, actor_type, action, entity_type, summary) VALUES ('a1', ?, 'SYSTEM', 'JOB_RUN_FAILED', 'Job', 'x')`, [clock.nowIso()]);
    expect(() => db.run(`UPDATE audit_log SET summary = 'y' WHERE id = 'a1'`)).toThrow(/AUDIT_LOG_APPEND_ONLY/);
    expect(() => db.run(`DELETE FROM audit_log WHERE id = 'a1'`)).toThrow(/AUDIT_LOG_APPEND_ONLY/);
  });

  it('transactions roll back and nest via savepoints; afterCommit runs only on commit', () => {
    const hooks: string[] = [];
    expect(() =>
      db.transaction(() => {
        fixtures.createUser({ role: 'HR', email: 'rollback@example.test' });
        db.afterCommit(() => hooks.push('no'));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(db.get(`SELECT 1 FROM users WHERE email = 'rollback@example.test'`)).toBeUndefined();
    db.transaction(() => {
      fixtures.createUser({ role: 'HR', email: 'outer@example.test' });
      try {
        db.transaction(() => {
          fixtures.createUser({ role: 'HR', email: 'inner@example.test' });
          throw new Error('inner');
        });
      } catch { /* swallowed */ }
      db.afterCommit(() => hooks.push('yes'));
    });
    expect(db.get(`SELECT 1 FROM users WHERE email = 'outer@example.test'`)).toBeDefined();
    expect(db.get(`SELECT 1 FROM users WHERE email = 'inner@example.test'`)).toBeUndefined();
    expect(hooks).toEqual(['yes']);
  });
});
