// In-process scheduler (spec 06 §9.1). Started by module.start() (main.ts only — never in tests).
// A 5 s tick drives: event re-dispatch, the email sender, the overstay check (every
// overstay_check_interval_seconds) and the daily purge (purge_run_time_local in campus tz, plus a
// catch-up when the last successful run is more than 24 h old). Settings are read on every tick.
// All "now" values come from the core clock, so the dev clock shift (V3) drives the jobs too.

import { clock, getSettings, logger, zonedTimeToUtc, campusDate } from '../../core';
import { setAfterNotificationsCreated } from './consumers';
import { runEventDispatcher, runSenderJob } from './jobs/dispatcher';
import { runOverstayCheck } from './jobs/overstay';
import { runRetentionPurge } from './jobs/purge';
import { lastRun } from './jobs/runner';

const TICK_MS = 5_000;

/** Most recent scheduled purge instant (today's run time in tz, or yesterday's if not reached yet). */
export function lastScheduledPurgeAt(now: Date, runTimeLocal: string, tz: string): Date {
  const hhmm = /^\d{2}:\d{2}$/.test(runTimeLocal) ? runTimeLocal : '02:00';
  const today = zonedTimeToUtc(`${campusDate(now, tz)}T${hhmm}`, tz);
  if (today.getTime() <= now.getTime()) return today;
  return zonedTimeToUtc(`${campusDate(new Date(now.getTime() - 86_400_000), tz)}T${hhmm}`, tz);
}

/** Purge is due when no successful/partial run has started since the last scheduled instant, or the last one is > 24 h old. */
export function isPurgeDue(now: Date, lastOkStartedAt: string | null, runTimeLocal: string, tz: string): boolean {
  if (!lastOkStartedAt) return true;
  const last = new Date(lastOkStartedAt).getTime();
  if (now.getTime() - last > 86_400_000) return true;
  return last < lastScheduledPurgeAt(now, runTimeLocal, tz).getTime();
}

function lastOkPurgeStart(): string | null {
  const ok = lastRun('purge', 'SUCCESS');
  const partial = lastRun('purge', 'PARTIAL');
  const a = ok?.started_at ?? null;
  const b = partial?.started_at ?? null;
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

export function startScheduler(): () => void {
  let stopped = false;
  let running = false;
  let lastOverstayAt = 0;
  let lastPurgeAttemptAt = 0;
  let kickTimer: NodeJS.Timeout | null = null;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const now = clock.now();
      const s = getSettings();
      await runEventDispatcher(now);
      await runSenderJob(now);
      if (now.getTime() - lastOverstayAt >= Math.max(10, s.overstayCheckIntervalSeconds) * 1000 || now.getTime() < lastOverstayAt) {
        lastOverstayAt = now.getTime();
        await runOverstayCheck(now);
      }
      // Retry a failed/locked purge at most every 15 min.
      if (isPurgeDue(now, lastOkPurgeStart(), s.purgeRunTimeLocal, s.campusTimezone) && Math.abs(now.getTime() - lastPurgeAttemptAt) > 15 * 60_000) {
        lastPurgeAttemptAt = now.getTime();
        const r = await runRetentionPurge(now);
        if (!r.skipped) logger.info('retention purge run', { status: r.status, counts: r.counts });
      }
    } catch (err) {
      logger.error('scheduler tick failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      running = false;
    }
  };

  // Send promptly after an event created notifications (debounced), instead of waiting for the tick.
  setAfterNotificationsCreated(() => {
    if (kickTimer || stopped) return;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      if (!stopped) runSenderJob(clock.now()).catch((err) => logger.error('sender kick failed', { error: String(err) }));
    }, 250);
    kickTimer.unref?.();
  });

  const interval = setInterval(() => void tick(), TICK_MS);
  interval.unref?.();
  const first = setTimeout(() => void tick(), 1_000);
  first.unref?.();
  logger.info('notification scheduler started');

  return () => {
    stopped = true;
    clearInterval(interval);
    clearTimeout(first);
    if (kickTimer) clearTimeout(kickTimer);
    setAfterNotificationsCreated(null);
  };
}
