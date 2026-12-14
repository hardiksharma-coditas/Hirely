// Short-polling hooks for security alerts (spec 06 §6): every 15 s while mounted, immediately on tab
// focus, and right after an acknowledgement (ALERTS_CHANGED_EVENT).
import { useCallback, useEffect, useRef, useState } from 'react';
import { ALERT_POLL_MS, alertsApi, type AlertDto } from './api';

export const ALERTS_CHANGED_EVENT = 'alerts:changed';

export function notifyAlertsChanged(): void {
  window.dispatchEvent(new CustomEvent(ALERTS_CHANGED_EVENT));
}

function usePoll(fn: () => Promise<void>, intervalMs: number): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    let cancelled = false;
    const run = () => {
      if (!cancelled) void ref.current();
    };
    run();
    const id = window.setInterval(run, intervalMs);
    const onFocus = () => run();
    const onVisible = () => {
      if (document.visibilityState === 'visible') run();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener(ALERTS_CHANGED_EVENT, onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener(ALERTS_CHANGED_EVENT, onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [intervalMs]);
}

/** Unacknowledged overstay alert count (null until the first answer). */
export function useAlertCount(intervalMs = ALERT_POLL_MS): number | null {
  const [count, setCount] = useState<number | null>(null);
  usePoll(async () => {
    try {
      const r = await alertsApi.count();
      setCount(r.count);
    } catch {
      /* keep the last value; the shell handles 401 */
    }
  }, intervalMs);
  return count;
}

/** Brief beep + vibration where the browser allows it (new alert arrived). */
export function signalNewAlert(): void {
  try {
    navigator.vibrate?.([200, 100, 200]);
  } catch {
    /* not supported */
  }
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.08;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.25);
    osc.onended = () => void ctx.close();
  } catch {
    /* autoplay blocked */
  }
}

export interface AlertsState {
  alerts: AlertDto[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  acknowledge: (id: string) => Promise<void>;
}

/** Alerts list with polling; signals when an unseen open alert appears. */
export function useAlerts(status: 'open' | 'all' = 'open', intervalMs = ALERT_POLL_MS): AlertsState {
  const [alerts, setAlerts] = useState<AlertDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seen = useRef<Set<string> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const list = await alertsApi.list(status);
      const openIds = list.filter((a) => a.open).map((a) => a.id);
      if (seen.current && openIds.some((id) => !seen.current!.has(id))) signalNewAlert();
      seen.current = new Set([...(seen.current ?? []), ...openIds]);
      setAlerts(list);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load alerts.');
    } finally {
      setLoading(false);
    }
  }, [status]);

  usePoll(refresh, intervalMs);

  const acknowledge = useCallback(
    async (id: string) => {
      await alertsApi.acknowledge(id);
      notifyAlertsChanged();
      await refresh();
    },
    [refresh],
  );

  return { alerts, loading, error, refresh, acknowledge };
}
