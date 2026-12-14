// Polling + shared stores for the security desk (spec 05 §5.7).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { alertsApi, securityApi, type SecurityAlert, type VisitCounts } from './api';
import { skewFrom } from './time';

export const POLL_MS = 30_000;
export const STALE_MS = 2 * 60_000;

function isVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/**
 * Run `fn` now and every `intervalMs` while the page is visible; refetch immediately when the page
 * becomes visible again or the network reconnects. Returns a manual `refresh`.
 */
export function useVisiblePolling(fn: () => Promise<unknown> | void, intervalMs = POLL_MS, enabled = true, key: unknown = null): () => void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(() => {
    void Promise.resolve(fnRef.current()).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!enabled) return;
    run();
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer === null) timer = setInterval(() => isVisible() && run(), intervalMs);
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (isVisible()) {
        run();
        start();
      } else stop();
    };
    if (isVisible()) start();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', run);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', run);
    };
  }, [enabled, intervalMs, run, key]);
  return run;
}

/** Re-render every `ms` (for ticking elapsed times). */
export function useTicker(ms = POLL_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

// ───────── tiny external store ─────────

function createStore<T>(initial: T) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next: T) {
      state = next;
      listeners.forEach((l) => l());
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    get size() {
      return listeners.size;
    },
  };
}

// ───────── campus counts (tab badges) ─────────

interface CountsState {
  counts: VisitCounts | null;
  updatedAt: number | null;
  skewMs: number;
}
const countsStore = createStore<CountsState>({ counts: null, updatedAt: null, skewMs: 0 });

/** Pages that already fetched a visits list push the counts in, so badges stay in sync. */
export function publishCounts(counts: VisitCounts, serverTime: string): void {
  countsStore.set({ counts, updatedAt: Date.now(), skewMs: skewFrom(serverTime) });
}

export async function refreshCounts(): Promise<void> {
  const r = await securityApi.visits('on-campus');
  publishCounts(r.counts, r.serverTime);
}

export function useVisitCounts(poll = true): CountsState {
  const state = useSyncExternalStore(countsStore.subscribe, countsStore.get, countsStore.get);
  useVisiblePolling(refreshCounts, POLL_MS, poll);
  return state;
}

// ───────── alert feed (M6) ─────────

interface AlertsState {
  /** null = feed unavailable (M6 route missing). */
  alerts: SecurityAlert[] | null;
  dismissed: Set<string>;
}
const alertsStore = createStore<AlertsState>({ alerts: null, dismissed: new Set() });

export async function refreshAlerts(): Promise<void> {
  const alerts = await alertsApi.open();
  alertsStore.set({ ...alertsStore.get(), alerts });
}

export async function acknowledgeAlert(id: string): Promise<void> {
  const s = alertsStore.get();
  const dismissed = new Set(s.dismissed).add(id);
  alertsStore.set({ alerts: s.alerts?.filter((a) => a.id !== id) ?? null, dismissed });
  try {
    await alertsApi.ack(id);
  } finally {
    await refreshAlerts().catch(() => undefined);
  }
}

export function useAlerts(poll = true): SecurityAlert[] | null {
  const state = useSyncExternalStore(alertsStore.subscribe, alertsStore.get, alertsStore.get);
  useVisiblePolling(refreshAlerts, 15_000, poll);
  return state.alerts?.filter((a) => !state.dismissed.has(a.id)) ?? null;
}

/** Test helper. */
export function __resetSecurityStores(): void {
  countsStore.set({ counts: null, updatedAt: null, skewMs: 0 });
  alertsStore.set({ alerts: null, dismissed: new Set() });
}
