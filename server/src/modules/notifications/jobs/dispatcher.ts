// Event dispatcher retries (spec 06 §9.2). The core bus delivers events right after commit; this job
// re-delivers PENDING/FAILED outbox rows that are due, and audits events that exhausted their attempts
// (EVENT_DISPATCH_FAILED — they stay FAILED, never silently dropped).

import { audit, clock, db, events } from '../../../core';
import { runNotificationSender, type SenderOptions } from '../outbox';
import { runJob, type JobBodyResult, type JobResult } from './runner';

export const EVENT_MAX_ATTEMPTS = 8;

export async function dispatchOnce(now: Date = clock.now()): Promise<JobBodyResult> {
  const scheduled = events.dispatchPending(100, EVENT_MAX_ATTEMPTS);
  if (scheduled > 0) await events.flush();
  const exhausted = db.all<{ id: string; type: string; last_error: string | null }>(
    `SELECT e.id, e.type, e.last_error FROM domain_events e
      WHERE e.status = 'FAILED' AND e.attempts >= ?
        AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.action = 'EVENT_DISPATCH_FAILED' AND a.entity_id = e.id)
      LIMIT 100`,
    [EVENT_MAX_ATTEMPTS],
  );
  for (const e of exhausted) {
    audit.log({
      action: 'EVENT_DISPATCH_FAILED',
      entityType: 'DomainEvent',
      entityId: e.id,
      actorType: 'SYSTEM',
      details: { type: e.type, lastError: (e.last_error ?? '').slice(0, 500) },
    });
  }
  void now;
  return { counts: { redelivered: scheduled, exhausted: exhausted.length } };
}

/** Event re-dispatch under its lock. Not recorded in job_runs (runs every few seconds). */
export function runEventDispatcher(now: Date = clock.now()): Promise<JobResult> {
  return runJob('dispatcher', dispatchOnce, { now, leaseMs: 60_000, record: false });
}

/** Email sender worker. Several senders are safe (per-row lease), the job lock just avoids overlap in-process. */
export function runSenderJob(now: Date = clock.now(), opts: SenderOptions = {}): Promise<JobResult> {
  return runJob(
    'sender',
    async (n) => {
      const c = await runNotificationSender(n, opts);
      return { counts: { ...c }, partial: c.dead > 0 };
    },
    { now, leaseMs: 5 * 60_000, record: false },
  );
}
