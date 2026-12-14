// Shared UI pieces for the security desk screens.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { CandidateState } from '../../../../shared/enums';
import { useAuth } from '../../core/auth';
import { acknowledgeAlert, STALE_MS, useAlerts, useTicker, useVisitCounts } from './hooks';
import { hhmm } from './time';

export const STATE_LABEL: Record<CandidateState, string> = {
  UNSCHEDULED: 'Not scheduled',
  SCHEDULED: 'Expected',
  CHECKED_IN: 'On campus',
  INTERVIEW_COMPLETE: 'Done, on campus',
  CHECKED_OUT: 'Checked out',
  REJECTED_AT_GATE: 'Rejected',
};

export function StatePill({ state }: { state: CandidateState }) {
  return <span className={`sec-pill sec-pill-${state.toLowerCase()}`}>{STATE_LABEL[state]}</span>;
}

export function Thumb({ url, purged, name }: { url: string | null; purged?: boolean; name: string }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [url]);
  if (!url || broken) {
    return (
      <span className="sec-thumb sec-thumb-empty" title={purged ? 'Photo removed under the retention policy' : 'Photo unavailable'} aria-label={`${name}: photo unavailable`}>
        {name.trim().charAt(0).toUpperCase() || '?'}
      </span>
    );
  }
  return <img className="sec-thumb" src={url} alt="" onError={() => setBroken(true)} />;
}

/** Top bar: title, alert bell, refresh, "Updated HH:MM" and the stale-data banner; plus the overstay alert banner. */
export function SecurityTopBar({ title, updatedAt, onRefresh, refreshing }: { title: string; updatedAt: number | null; onRefresh?: () => void; refreshing?: boolean }) {
  const auth = useAuth();
  const now = useTicker(15_000);
  const alerts = useAlerts();
  useVisitCounts(true);
  const navigate = useNavigate();
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine !== false);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  const stale = !online || (updatedAt !== null && now - updatedAt > STALE_MS);
  const first = alerts?.[0];
  return (
    <>
      <header className="sec-topbar">
        <h1 className="sec-title">{title}</h1>
        <div className="sec-topbar-actions">
          {alerts !== null && (
            <Link to="/security/done" className="sec-bell" aria-label={`${alerts.length} unacknowledged alerts`}>
              🔔{alerts.length > 0 && <span className="sec-badge sec-badge-red">{alerts.length}</span>}
            </Link>
          )}
          {onRefresh && (
            <button type="button" className="sec-icon-btn" onClick={onRefresh} aria-label="Refresh" disabled={refreshing}>
              ⟳
            </button>
          )}
        </div>
      </header>
      {updatedAt !== null && <p className="sec-updated">Updated {hhmm(new Date(updatedAt).toISOString(), auth.timezone)}</p>}
      {stale && (
        <div className="sec-banner sec-banner-amber" role="status">
          Offline, data may be stale.
        </div>
      )}
      {first && (
        <div className="sec-banner sec-banner-red" role="alert">
          <span>
            <strong>⚑ {first.title}</strong>
            {first.candidateName ? ` — ${first.candidateName}` : ''}
            {first.minutesSinceCompletion !== null ? `, ${first.minutesSinceCompletion} min since interview done` : first.body ? ` — ${first.body}` : ''}
            {alerts!.length > 1 ? ` (+${alerts!.length - 1} more)` : ''}
          </span>
          <span className="sec-row">
            <button type="button" className="sec-btn sec-btn-small" onClick={() => navigate('/security/done')}>
              View
            </button>
            <button type="button" className="sec-btn sec-btn-small" onClick={() => void acknowledgeAlert(first.id)} aria-label="Acknowledge alert">
              ✓
            </button>
          </span>
        </div>
      )}
    </>
  );
}

/** Full-screen image viewer with native pinch-zoom; `compare` shows two images split. */
export function ImageViewer({
  images,
  onClose,
}: {
  images: Array<{ url: string | null; label: string; isPdf?: boolean }>;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="sec-viewer" role="dialog" aria-modal="true" aria-label="Image viewer">
      <button ref={closeRef} type="button" className="sec-btn sec-viewer-close" onClick={onClose}>
        ✕ Close
      </button>
      <div className={`sec-viewer-body ${images.length > 1 ? 'sec-viewer-split' : ''}`}>
        {images.map((img) => (
          <figure key={img.label} className="sec-viewer-pane">
            {img.url ? (
              img.isPdf ? (
                <object data={img.url} type="application/pdf" className="sec-viewer-pdf" aria-label={img.label}>
                  <a href={img.url} target="_blank" rel="noreferrer" className="sec-btn">
                    Open document
                  </a>
                </object>
              ) : (
                <img src={img.url} alt={img.label} />
              )
            ) : (
              <div className="sec-img-placeholder">Not available</div>
            )}
            <figcaption>{img.label}</figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}

/** Modal dialog / bottom sheet (bottom sheet on phones via CSS). */
export function Sheet({ title, children, onClose, labelledBy }: { title: string; children: ReactNode; onClose: () => void; labelledBy?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('input, button, textarea')?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const id = labelledBy ?? 'sec-sheet-title';
  return (
    <div className="sec-sheet-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="sec-sheet" role="dialog" aria-modal="true" aria-labelledby={id} ref={ref}>
        <h2 id={id} className="sec-sheet-title">
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}

export function Toast({ message, onDone }: { message: string | null; onDone: () => void }) {
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(onDone, 4000);
    return () => clearTimeout(t);
  }, [message, onDone]);
  if (!message) return null;
  return (
    <div className="sec-toast" role="status">
      {message}
    </div>
  );
}

// ───────── nav badges (rendered by the shell next to the nav label) ─────────

export function OnCampusBadge() {
  const { counts } = useVisitCounts(false);
  if (!counts) return null;
  return <span className="sec-badge">{counts.onCampus}</span>;
}

export function DoneBadge() {
  const { counts } = useVisitCounts(false);
  if (!counts) return null;
  return (
    <span className={`sec-badge ${counts.overstay > 0 ? 'sec-badge-red' : 'sec-badge-amber'}`} aria-label={counts.overstay > 0 ? `${counts.doneStillOnCampus}, ${counts.overstay} overstaying` : undefined}>
      {counts.doneStillOnCampus}
      {counts.overstay > 0 ? ' ●' : ''}
    </span>
  );
}
