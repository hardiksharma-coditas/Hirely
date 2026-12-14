// T5.5 "On campus now" and T5.6 "Interview done, still on campus" + T5.7 check-out (spec 05 §5.5–5.7).
import { useCallback, useMemo, useState } from 'react';
import { ApiClientError, errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import { securityApi, type VisitItem, type VisitsResponse, type VisitsView } from './api';
import { SecurityTopBar, Sheet, Thumb, Toast } from './components';
import { publishCounts, refreshCounts, useTicker, useVisiblePolling } from './hooks';
import { dayAndTime, formatDuration, hhmm, minutesSince, serverNow, skewFrom } from './time';

interface LiveRow extends VisitItem {
  liveMinutesSinceCompletion: number | null;
  liveOverstay: boolean;
}

/** Recompute elapsed minutes and the overstay flag on the client between polls (skew-corrected). */
export function withLiveOverstay(items: VisitItem[], threshold: number, skewMs: number, deviceNow = Date.now()): LiveRow[] {
  return items.map((it) => {
    const m = it.interviewComplete ? (minutesSince(it.completionClockStart ?? it.completedAt, skewMs, deviceNow) ?? it.minutesSinceCompletion) : null;
    return { ...it, liveMinutesSinceCompletion: m, liveOverstay: it.interviewComplete && m !== null && m >= threshold };
  });
}

export function sortDone(rows: LiveRow[]): LiveRow[] {
  return [...rows].sort(
    (a, b) => Number(b.liveOverstay) - Number(a.liveOverstay) || (b.liveMinutesSinceCompletion ?? 0) - (a.liveMinutesSinceCompletion ?? 0),
  );
}

export function VisitsPage({ view }: { view: VisitsView }) {
  const auth = useAuth();
  const tz = auth.timezone;
  const [data, setData] = useState<VisitsResponse | null>(null);
  const [skew, setSkew] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [checkoutRow, setCheckoutRow] = useState<LiveRow | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const deviceNow = useTicker(30_000);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await securityApi.visits(view);
      setData(r);
      setSkew(skewFrom(r.serverTime));
      publishCounts(r.counts, r.serverTime);
      setUpdatedAt(Date.now());
      setError(null);
      setRemoved(new Set());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [view]);
  const refresh = useVisiblePolling(load, undefined, true, view);

  const rows = useMemo(() => {
    if (!data) return [];
    const live = withLiveOverstay(
      data.items.filter((i) => !removed.has(i.visitId)),
      data.overstayThresholdMinutes,
      skew,
      deviceNow,
    );
    return view === 'done-still-on-campus' ? sortDone(live) : live;
  }, [data, removed, skew, deviceNow, view]);

  const nowMs = serverNow(skew, deviceNow);
  const title = view === 'on-campus' ? `On campus (${rows.length})` : `Done, still on campus (${rows.length})`;

  const onCheckedOut = (_row: LiveRow, message: string) => {
    setCheckoutRow(null);
    setToast(message);
    void load();
    void refreshCounts().catch(() => undefined);
  };

  return (
    <div className={`sec-page ${view === 'done-still-on-campus' ? 'sec-done-page' : ''}`}>
      <SecurityTopBar title={title} updatedAt={updatedAt} onRefresh={refresh} refreshing={loading} />
      <Toast message={toast} onDone={() => setToast(null)} />
      {error && (
        <div className="sec-banner sec-banner-red" role="alert">
          {error}
        </div>
      )}
      {data === null && !error ? (
        <p className="sec-hint">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="sec-empty">{view === 'on-campus' ? 'Nobody is checked in right now.' : 'No candidate is waiting to leave.'}</p>
      ) : (
        <ul className="sec-list">
          {rows.map((r) => (
            <VisitRow key={r.visitId} row={r} tz={tz} nowMs={nowMs} view={view} onCheckout={() => setCheckoutRow(r)} />
          ))}
        </ul>
      )}
      {checkoutRow && (
        <CheckoutSheet
          row={checkoutRow}
          tz={tz}
          onClose={() => setCheckoutRow(null)}
          onOptimisticRemove={(id, undo) =>
            setRemoved((s) => {
              const n = new Set(s);
              if (undo) n.delete(id);
              else n.add(id);
              return n;
            })
          }
          onDone={onCheckedOut}
        />
      )}
    </div>
  );
}

function VisitRow({ row, tz, nowMs, view, onCheckout }: { row: LiveRow; tz: string; nowMs: number; view: VisitsView; onCheckout: () => void }) {
  const sinceIn = minutesSince(row.checkInAt, 0, nowMs);
  const next = row.currentOrNextRound;
  const inProgress = next && Date.parse(next.start) <= nowMs && nowMs < Date.parse(next.end);
  const cls = ['sec-card', row.interviewComplete && view === 'done-still-on-campus' ? 'sec-card-done' : '', row.liveOverstay ? 'sec-card-overstay' : ''].join(' ');
  return (
    <li className={cls}>
      <Thumb url={row.thumbnailUrl} purged={row.thumbnailPurged} name={row.name} />
      <div className="sec-card-main">
        <div className="sec-card-line">
          <strong className="sec-name">{row.name}</strong>
          {row.liveOverstay && <span className="sec-flag">⚑ OVERSTAY</span>}
        </div>
        {view === 'done-still-on-campus' ? (
          <div className="sec-card-line">
            <span>
              Done {hhmm(row.completedAt, tz)} · {formatDuration(row.liveMinutesSinceCompletion)}
            </span>
          </div>
        ) : (
          <div className="sec-card-line">
            <span>
              In {dayAndTime(row.checkInAt, tz, nowMs)} ({formatDuration(sinceIn)})
            </span>
            {row.interviewComplete && <span className="sec-tag-done">Done ✓</span>}
          </div>
        )}
        <div className="sec-card-line sec-muted">
          {row.interviewComplete
            ? `Checked in by ${row.checkedInByName}`
            : next
              ? inProgress
                ? `R${next.roundNumber} in progress · ${next.interviewerName}`
                : `R${next.roundNumber} ${hhmm(next.start, tz)} · ${next.interviewerName}`
              : 'No active rounds'}
        </div>
        {row.overstayAlertSentAt && <div className="sec-card-line sec-muted">Alert sent {hhmm(row.overstayAlertSentAt, tz)}</div>}
      </div>
      <button type="button" className={`sec-btn ${row.interviewComplete ? 'sec-btn-primary' : ''}`} onClick={onCheckout}>
        Check out
      </button>
    </li>
  );
}

function CheckoutSheet({
  row,
  tz,
  onClose,
  onOptimisticRemove,
  onDone,
}: {
  row: LiveRow;
  tz: string;
  onClose: () => void;
  onOptimisticRemove: (visitId: string, undo: boolean) => void;
  onDone: (row: LiveRow, message: string) => void;
}) {
  const early = !row.interviewComplete;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const noteOk = note.trim().length >= 5 && note.trim().length <= 500;
  const pendingRounds = row.roundsToday.filter((r) => r.status === 'SCHEDULED');

  const go = async () => {
    setBusy(true);
    setErr(null);
    onOptimisticRemove(row.visitId, false);
    try {
      const r = await securityApi.checkout(row.visitId, early ? { confirmEarly: true, note: note.trim() } : {});
      onDone(row, `${row.name} checked out at ${hhmm(r.checkOutAt, tz)}${r.checkoutType === 'EARLY' ? ' (early)' : ''}`);
    } catch (e) {
      if (e instanceof ApiClientError && e.code === 'ALREADY_CHECKED_OUT') {
        onDone(row, `${row.name} was already checked out`);
        return;
      }
      onOptimisticRemove(row.visitId, true);
      setErr(e instanceof ApiClientError && e.code === 'EARLY_CHECKOUT_NOT_CONFIRMED' ? 'The interview is not complete — add a note and confirm the early check-out.' : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title={early ? `Check out ${row.name} early?` : `Check out ${row.name}?`} onClose={onClose}>
      {early && (
        <>
          <div className="sec-banner sec-banner-amber" role="status">
            Interview not complete
            {pendingRounds.length > 0 ? ` (${pendingRounds.map((r) => `R${r.roundNumber} at ${hhmm(r.start, tz)}`).join(', ')} still scheduled)` : ''}.
          </div>
          <label className="sec-field">
            <span>Note (required)</span>
            <textarea value={note} maxLength={500} rows={3} onChange={(e) => setNote(e.target.value)} placeholder="Why is the candidate leaving early? (5–500 characters)" />
          </label>
        </>
      )}
      {err && <p className="sec-error-text">{err}</p>}
      <div className="sec-row">
        <button type="button" className="sec-btn sec-btn-grow" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button type="button" className={`sec-btn sec-btn-grow ${early ? 'sec-btn-danger' : 'sec-btn-primary'}`} disabled={busy || (early && !noteOk)} onClick={() => void go()}>
          {busy ? 'Checking out…' : early ? 'Check out early' : 'Check out'}
        </button>
      </div>
    </Sheet>
  );
}
