// Job infrastructure (spec 06 §3.4, §9.1–9.2): single-runner lease locks (job_locks), run history
// (job_runs), failure audit. Every job body is `(now) => counts`; the scheduler only calls runJob().

import { randomUUID } from 'node:crypto';
import { audit, clock, db, logger, parseJson } from '../../../core';

export type JobName = 'dispatcher' | 'sender' | 'overstay' | 'purge';
export type JobStatus = 'SUCCESS' | 'PARTIAL' | 'FAILED';

export interface JobBodyResult {
  counts: Record<string, number>;
  /** PARTIAL when some items failed but the run completed. */
  partial?: boolean;
}

export type JobResult =
  | { skipped: true; reason: 'LOCKED' }
  | { skipped: false; runId: string; status: JobStatus; counts: Record<string, number>; error?: string };

export interface JobRunRow {
  id: string;
  job_name: string;
  started_at: string;
  finished_at: string | null;
  status: 'RUNNING' | JobStatus;
  counts: string;
  error: string | null;
}

const INSTANCE_ID = `${process.pid}-${randomUUID().slice(0, 8)}`;

/** Try to take (or renew) the lease for a job. Returns the owner token, or null when another runner holds it. */
export function acquireLock(name: string, now: Date, leaseMs: number, owner: string = `${INSTANCE_ID}:${randomUUID().slice(0, 8)}`): string | null {
  const until = new Date(now.getTime() + leaseMs).toISOString();
  const res = db.run(
    `INSERT INTO job_locks (job_name, owner_id, locked_until) VALUES (?, ?, ?)
     ON CONFLICT(job_name) DO UPDATE SET owner_id = excluded.owner_id, locked_until = excluded.locked_until
       WHERE job_locks.locked_until <= ? OR job_locks.owner_id = excluded.owner_id`,
    [name, owner, until, now.toISOString()],
  );
  return res.changes > 0 ? owner : null;
}

export function releaseLock(name: string, owner: string): void {
  db.run('DELETE FROM job_locks WHERE job_name = ? AND owner_id = ?', [name, owner]);
}

/**
 * Run a job body under its lease lock and record a JobRun. A failed body is recorded as FAILED with a
 * JOB_RUN_FAILED audit row; the next scheduled tick is the retry (jobs are state-based).
 */
export async function runJob(
  name: JobName,
  body: (now: Date) => JobBodyResult | Promise<JobBodyResult>,
  opts: { now?: Date; leaseMs?: number; record?: boolean } = {},
): Promise<JobResult> {
  const now = opts.now ?? clock.now();
  const owner = acquireLock(name, now, opts.leaseMs ?? 120_000);
  if (!owner) return { skipped: true, reason: 'LOCKED' };
  const record = opts.record !== false;
  const runId = randomUUID();
  if (record) {
    db.run(`INSERT INTO job_runs (id, job_name, started_at, status) VALUES (?, ?, ?, 'RUNNING')`, [runId, name, now.toISOString()]);
  }
  try {
    const result = await body(now);
    const status: JobStatus = result.partial ? 'PARTIAL' : 'SUCCESS';
    if (record) {
      db.run(`UPDATE job_runs SET status = ?, finished_at = ?, counts = ? WHERE id = ?`, [status, clock.nowIso(), JSON.stringify(result.counts), runId]);
    }
    return { skipped: false, runId, status, counts: result.counts };
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
    logger.error('job run failed', { job: name, error: message });
    try {
      db.transaction(() => {
        if (record) db.run(`UPDATE job_runs SET status = 'FAILED', finished_at = ?, error = ? WHERE id = ?`, [clock.nowIso(), message, runId]);
        else db.run(`INSERT INTO job_runs (id, job_name, started_at, finished_at, status, error) VALUES (?, ?, ?, ?, 'FAILED', ?)`, [runId, name, now.toISOString(), clock.nowIso(), message]);
        audit.log({ action: 'JOB_RUN_FAILED', entityType: 'JobRun', entityId: runId, actorType: 'SYSTEM', details: { jobName: name, error: message } });
      });
    } catch (e) {
      logger.error('could not record job failure', { job: name, error: String(e) });
    }
    return { skipped: false, runId, status: 'FAILED', counts: {}, error: message };
  } finally {
    try {
      releaseLock(name, owner);
    } catch {
      /* DB closed (tests) */
    }
  }
}

export function lastRun(name: JobName, status?: JobStatus): JobRunRow | undefined {
  return status
    ? db.get<JobRunRow>('SELECT * FROM job_runs WHERE job_name = ? AND status = ? ORDER BY started_at DESC, rowid DESC LIMIT 1', [name, status])
    : db.get<JobRunRow>('SELECT * FROM job_runs WHERE job_name = ? ORDER BY started_at DESC, rowid DESC LIMIT 1', [name]);
}

export function recentRuns(limit = 50, name?: string): Array<Omit<JobRunRow, 'counts'> & { counts: Record<string, number> }> {
  const rows = name
    ? db.all<JobRunRow>('SELECT * FROM job_runs WHERE job_name = ? ORDER BY started_at DESC, rowid DESC LIMIT ?', [name, limit])
    : db.all<JobRunRow>('SELECT * FROM job_runs ORDER BY started_at DESC, rowid DESC LIMIT ?', [limit]);
  return rows.map((r) => ({ ...r, counts: parseJson<Record<string, number>>(r.counts, {}) }));
}
