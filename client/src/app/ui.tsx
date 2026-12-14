// Shared UI kit (owned by M7, spec 07 §7.3–7.4). Every module may import from here:
//
//   import { PageHeader, Card, Button, Table, StateBadge, Loading, EmptyState, ErrorState, useAsync } from '../../app/ui';
//
// Styling lives in app/app.css (CSS variables, class prefix "ui-"). Plain <table>, <button>, <input>,
// <select> and <label> elements are styled globally too, so module screens look consistent without these.
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type DependencyList,
  type ReactNode,
} from 'react';
import { Link } from 'react-router-dom';
import type { CandidateState, Role } from '../../../shared/enums';
import { formatDateTime, formatTime } from '../../../shared/time';
import { errorMessage } from '../core/api';
import { useAuth } from '../core/auth';

const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ');

// ───────── layout ─────────

export function PageHeader({ title, subtitle, actions, back }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; back?: { to: string; label?: string } }) {
  useEffect(() => {
    if (typeof title === 'string') document.title = `${title} · Campus Interviews`;
  }, [title]);
  return (
    <div className="ui-page-header">
      <div className="ui-page-header__text">
        {back ? (
          <Link className="ui-back" to={back.to}>
            ← {back.label ?? 'Back'}
          </Link>
        ) : null}
        <h1>{title}</h1>
        {subtitle ? <p className="ui-muted">{subtitle}</p> : null}
      </div>
      {actions ? <div className="ui-page-header__actions">{actions}</div> : null}
    </div>
  );
}

export function Card({ title, actions, children, className, footer }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; footer?: ReactNode }) {
  return (
    <section className={cx('ui-card', className)}>
      {title || actions ? (
        <header className="ui-card__header">
          {title ? <h2>{title}</h2> : <span />}
          {actions ? <div className="ui-card__actions">{actions}</div> : null}
        </header>
      ) : null}
      <div className="ui-card__body">{children}</div>
      {footer ? <footer className="ui-card__footer">{footer}</footer> : null}
    </section>
  );
}

export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('ui-toolbar', className)}>{children}</div>;
}

// ───────── buttons ─────────

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

export function Button({
  variant = 'secondary',
  size,
  loading,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: 'sm' | 'md'; loading?: boolean }) {
  return (
    <button
      type={type}
      className={cx('ui-btn', `ui-btn--${variant}`, size === 'sm' && 'ui-btn--sm', className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner small /> : null}
      {children}
    </button>
  );
}

export function LinkButton({ to, children, variant = 'secondary', size }: { to: string; children: ReactNode; variant?: ButtonVariant; size?: 'sm' | 'md' }) {
  return (
    <Link to={to} className={cx('ui-btn', `ui-btn--${variant}`, size === 'sm' && 'ui-btn--sm')}>
      {children}
    </Link>
  );
}

// ───────── standard states ─────────

export function Spinner({ small, label }: { small?: boolean; label?: string }) {
  return <span className={cx('ui-spinner', small && 'ui-spinner--sm')} role="status" aria-label={label ?? 'Loading'} />;
}

/** Skeleton placeholder in the rough shape of the widget (spec 07 §7.3: never a blank screen). */
export function Skeleton({ lines = 3, height, className }: { lines?: number; height?: number | string; className?: string }) {
  if (height !== undefined) return <div className={cx('ui-skeleton', className)} style={{ height }} aria-hidden="true" />;
  return (
    <div className={cx('ui-skeleton-lines', className)} aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="ui-skeleton" style={{ width: `${90 - ((i * 17) % 35)}%` }} />
      ))}
    </div>
  );
}

export function Loading({ label = 'Loading…', lines = 3 }: { label?: string; lines?: number }) {
  return (
    <div className="ui-loading" role="status" aria-live="polite">
      <span className="ui-visually-hidden">{label}</span>
      <Skeleton lines={lines} />
    </div>
  );
}

export function EmptyState({ icon = '○', title, children, action }: { icon?: ReactNode; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="ui-empty">
      <div className="ui-empty__icon" aria-hidden="true">
        {icon}
      </div>
      <p className="ui-empty__title">{title}</p>
      {children ? <div className="ui-muted">{children}</div> : null}
      {action ? <div className="ui-empty__action">{action}</div> : null}
    </div>
  );
}

export function ErrorState({ title = 'Something went wrong', error, onRetry }: { title?: ReactNode; error?: unknown; onRetry?: () => void }) {
  return (
    <div className="ui-error" role="alert">
      <p className="ui-error__title">{title}</p>
      {error ? <p className="ui-muted">{errorMessage(error)}</p> : null}
      {onRetry ? (
        <Button size="sm" onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export function Alert({ tone = 'info', title, children }: { tone?: Tone; title?: ReactNode; children?: ReactNode }) {
  return (
    <div className={cx('ui-alert', `ui-alert--${tone}`)} role={tone === 'danger' ? 'alert' : 'status'}>
      {title ? <strong>{title}</strong> : null}
      {children ? <div>{children}</div> : null}
    </div>
  );
}

/** Renders loading / error / empty / content for one async widget. */
export function AsyncBlock<T>({
  state,
  errorTitle,
  isEmpty,
  empty,
  lines,
  children,
}: {
  state: AsyncState<T>;
  errorTitle?: ReactNode;
  isEmpty?: (data: T) => boolean;
  empty?: ReactNode;
  lines?: number;
  children: (data: T) => ReactNode;
}) {
  if (state.data === undefined && state.loading) return <Loading lines={lines} />;
  if (state.data === undefined && state.error) return <ErrorState title={errorTitle} error={state.error} onRetry={state.reload} />;
  if (state.data === undefined) return <Loading lines={lines} />;
  if (isEmpty?.(state.data) && empty) return <>{empty}</>;
  return <>{children(state.data)}</>;
}

// ───────── chips & badges ─────────

export function StatusChip({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span className={cx('ui-chip', `ui-chip--${tone}`)} title={title}>
      {children}
    </span>
  );
}

/** One colour + label per derived candidate state, used by every module (spec 07 §7.4). */
export const CANDIDATE_STATE_META: Record<CandidateState, { label: string; tone: Tone }> = {
  UNSCHEDULED: { label: 'Unscheduled', tone: 'neutral' },
  SCHEDULED: { label: 'Scheduled', tone: 'neutral' },
  CHECKED_IN: { label: 'Checked in', tone: 'info' },
  INTERVIEW_COMPLETE: { label: 'Interview complete', tone: 'warning' },
  CHECKED_OUT: { label: 'Checked out', tone: 'success' },
  REJECTED_AT_GATE: { label: 'Rejected at gate', tone: 'danger' },
};

export function StateBadge({ state }: { state: CandidateState | string | null | undefined }) {
  if (!state) return null;
  const meta = CANDIDATE_STATE_META[state as CandidateState] ?? { label: state, tone: 'neutral' as Tone };
  return (
    <span className={cx('ui-chip', `ui-chip--${meta.tone}`, `ui-state--${String(state).toLowerCase()}`)} data-state={state}>
      {meta.label}
    </span>
  );
}

const ROUND_STATUS_TONE: Record<string, Tone> = { SCHEDULED: 'info', COMPLETED: 'success', NO_SHOW: 'warning', CANCELLED: 'neutral' };
const ROUND_RESULT_TONE: Record<string, Tone> = { PASS: 'success', FAIL: 'danger', HOLD: 'warning' };
const humanize = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');

export function RoundStatusChip({ status, result }: { status: string; result?: string | null }) {
  return (
    <span className="ui-chip-group">
      <StatusChip tone={ROUND_STATUS_TONE[status] ?? 'neutral'}>{humanize(status)}</StatusChip>
      {result ? <StatusChip tone={ROUND_RESULT_TONE[result] ?? 'neutral'}>{result}</StatusChip> : null}
    </span>
  );
}

export const ROLE_LABELS: Record<Role, string> = { ADMIN: 'Admin', HR: 'HR', INTERVIEWER: 'Interviewer', SECURITY: 'Security' };

export function RoleBadge({ role }: { role: Role | string | null | undefined }) {
  if (!role) return null;
  return <span className={cx('ui-role', `ui-role--${String(role).toLowerCase()}`)}>{ROLE_LABELS[role as Role] ?? role}</span>;
}

/** Small numeric badge (nav items, tabs). Renders nothing for 0 unless showZero. */
export function CountBadge({ count, tone = 'danger', showZero, label }: { count: number | null | undefined; tone?: Tone; showZero?: boolean; label?: string }) {
  if (!count && !showZero) return null;
  return (
    <span className={cx('ui-count', `ui-count--${tone}`)} aria-label={label ? `${count} ${label}` : undefined}>
      {count ?? 0}
    </span>
  );
}

// ───────── dates (one format everywhere: "13 Dec 2026, 10:41", UTC on hover) ─────────

export function useCampusTime() {
  const { timezone } = useAuth();
  return {
    timezone,
    dateTime: (v: string | Date) => formatDateTime(v, timezone),
    time: (v: string | Date) => formatTime(v, timezone),
  };
}

export function DateTime({ value, mode = 'datetime', fallback = '—' }: { value: string | Date | null | undefined; mode?: 'datetime' | 'time'; fallback?: string }) {
  const { timezone } = useAuth();
  if (!value) return <span className="ui-muted">{fallback}</span>;
  const iso = typeof value === 'string' ? value : value.toISOString();
  return (
    <time dateTime={iso} title={`${new Date(iso).toISOString().replace('.000Z', 'Z')} (UTC)`}>
      {mode === 'time' ? formatTime(iso, timezone) : formatDateTime(iso, timezone)}
    </time>
  );
}

// ───────── tiles ─────────

export function StatTile({
  label,
  value,
  tone = 'neutral',
  to,
  onClick,
  active,
  hint,
}: {
  label: ReactNode;
  value: ReactNode;
  tone?: Tone;
  to?: string;
  onClick?: () => void;
  active?: boolean;
  hint?: ReactNode;
}) {
  const body = (
    <>
      <span className="ui-tile__value">{value}</span>
      <span className="ui-tile__label">{label}</span>
      {hint ? <span className="ui-tile__hint">{hint}</span> : null}
    </>
  );
  const cls = cx('ui-tile', `ui-tile--${tone}`, active && 'ui-tile--active', (to || onClick) && 'ui-tile--clickable');
  if (to)
    return (
      <Link to={to} className={cls}>
        {body}
      </Link>
    );
  if (onClick)
    return (
      <button type="button" className={cls} onClick={onClick} aria-pressed={active}>
        {body}
      </button>
    );
  return <div className={cls}>{body}</div>;
}

export function TileRow({ children }: { children: ReactNode }) {
  return <div className="ui-tiles">{children}</div>;
}

// ───────── table ─────────

export interface Column<T> {
  key: string;
  header: ReactNode;
  render?: (row: T) => ReactNode;
  /** Value used for client-side sorting (enables a sortable header). */
  sortValue?: (row: T) => string | number | null | undefined;
  className?: string;
  width?: number | string;
}

export function Table<T>({
  columns,
  rows,
  rowKey,
  onRowClick,
  empty,
  caption,
  dense,
  initialSort,
}: {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  empty?: ReactNode;
  caption?: ReactNode;
  dense?: boolean;
  initialSort?: { key: string; dir: 'asc' | 'desc' };
}) {
  const [sort, setSort] = useState(initialSort ?? null);
  const sorted = (() => {
    if (!sort) return rows;
    const col = columns.find((c) => c.key === sort.key);
    if (!col?.sortValue) return rows;
    const get = col.sortValue;
    return [...rows].sort((a, b) => {
      const x = get(a) ?? '';
      const y = get(b) ?? '';
      const r = x < y ? -1 : x > y ? 1 : 0;
      return sort.dir === 'asc' ? r : -r;
    });
  })();
  if (rows.length === 0 && empty) return <>{empty}</>;
  return (
    <div className="ui-table-wrap">
      <table className={cx('ui-table', dense && 'ui-table--dense', onRowClick && 'ui-table--clickable')}>
        {caption ? <caption className="ui-visually-hidden">{caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((c) => {
              const active = sort?.key === c.key;
              return (
                <th
                  key={c.key}
                  scope="col"
                  className={c.className}
                  style={c.width ? { width: c.width } : undefined}
                  aria-sort={active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                >
                  {c.sortValue ? (
                    <button
                      type="button"
                      className="ui-th-sort"
                      onClick={() => setSort({ key: c.key, dir: active && sort!.dir === 'asc' ? 'desc' : 'asc' })}
                    >
                      {c.header}
                      <span aria-hidden="true">{active ? (sort!.dir === 'asc' ? ' ▲' : ' ▼') : ' ↕'}</span>
                    </button>
                  ) : (
                    c.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row) => (
            <tr
              key={rowKey(row)}
              onClick={onRowClick ? () => onRowClick(row) : undefined}
              onKeyDown={
                onRowClick
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onRowClick(row);
                      }
                    }
                  : undefined
              }
              tabIndex={onRowClick ? 0 : undefined}
            >
              {columns.map((c) => (
                <td key={c.key} className={c.className} data-label={typeof c.header === 'string' ? c.header : undefined}>
                  {c.render ? c.render(row) : String((row as Record<string, unknown>)[c.key] ?? '')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Keyset pager: same place under every table. */
export function Pager({ onNewer, onOlder, hasNewer, hasOlder, info, children }: { onNewer?: () => void; onOlder?: () => void; hasNewer?: boolean; hasOlder?: boolean; info?: ReactNode; children?: ReactNode }) {
  return (
    <nav className="ui-pager" aria-label="Pagination">
      <span className="ui-muted">{info}</span>
      <span className="ui-pager__buttons">
        <Button size="sm" onClick={onNewer} disabled={!hasNewer}>
          ◀ Newer
        </Button>
        <Button size="sm" onClick={onOlder} disabled={!hasOlder}>
          Older ▶
        </Button>
        {children}
      </span>
    </nav>
  );
}

// ───────── forms ─────────

export function Field({ label, hint, error, children, className }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: (id: string) => ReactNode; className?: string }) {
  const id = useId();
  return (
    <div className={cx('ui-field', !!error && 'ui-field--error', className)}>
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && !error ? <small className="ui-muted">{hint}</small> : null}
      {error ? (
        <small className="ui-field__error" role="alert">
          {error}
        </small>
      ) : null}
    </div>
  );
}

// ───────── overlays ─────────

function useEscape(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose]);
}

function useFocusOnOpen(open: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => prev?.focus?.();
  }, [open]);
  return ref;
}

export function Modal({ open, title, onClose, children, footer, wide }: { open: boolean; title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEscape(open, onClose);
  const ref = useFocusOnOpen(open);
  if (!open) return null;
  return (
    <div className="ui-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={cx('ui-modal', wide && 'ui-modal--wide')} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined} tabIndex={-1} ref={ref}>
        <header className="ui-modal__header">
          <h2>{title}</h2>
          <button type="button" className="ui-icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="ui-modal__body">{children}</div>
        {footer ? <footer className="ui-modal__footer">{footer}</footer> : null}
      </div>
    </div>
  );
}

export function Drawer({ open, title, onClose, children }: { open: boolean; title: ReactNode; onClose: () => void; children: ReactNode }) {
  useEscape(open, onClose);
  const ref = useFocusOnOpen(open);
  if (!open) return null;
  return (
    <div className="ui-overlay ui-overlay--drawer" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="ui-drawer" role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined} tabIndex={-1} ref={ref}>
        <header className="ui-modal__header">
          <h2>{title}</h2>
          <button type="button" className="ui-icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="ui-drawer__body">{children}</div>
      </aside>
    </div>
  );
}

/**
 * The one confirmation dialog for destructive actions (spec 07 §7.4). Wording pattern:
 *   title "Cancel round 2?"  ·  body: consequence  ·  confirm "Cancel round"  ·  dismiss "Keep it".
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Keep it',
  danger = true,
  busy,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: ReactNode;
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      open={open}
      title={title}
      onClose={onCancel}
      footer={
        <>
          <Button onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Modal>
  );
}

// ───────── files ─────────

/** Grey placeholder for a purged / missing file. Never a broken image. */
export function FilePlaceholder({ label = 'File deleted (retention)', height = 180 }: { label?: ReactNode; height?: number | string }) {
  return (
    <div className="ui-file-placeholder" style={{ minHeight: height }} role="img" aria-label={typeof label === 'string' ? label : 'File unavailable'}>
      {label}
    </div>
  );
}

/**
 * Image from a signed link. On a load error it calls onExpired once (to fetch a fresh link);
 * if that fails too (or no handler), it shows the placeholder.
 */
export function SafeImage({ src, alt, onExpired, height = 180, placeholder }: { src: string | null | undefined; alt: string; onExpired?: () => void; height?: number | string; placeholder?: ReactNode }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const retried = useRef(false);
  if (!src || failedSrc === src) return <FilePlaceholder height={height} label={placeholder} />;
  return (
    <img
      className="ui-image"
      src={src}
      alt={alt}
      style={{ maxHeight: height }}
      onError={() => {
        if (onExpired && !retried.current) {
          retried.current = true;
          onExpired();
        } else setFailedSrc(src);
      }}
    />
  );
}

// ───────── data hooks ─────────

export interface AsyncState<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  /** Last successful load. */
  updatedAt: Date | null;
  /** Consecutive failures since the last success. */
  failures: number;
  reload: () => void;
}

/** Load data; re-runs when deps change. Keeps the previous data while reloading. */
export function useAsync<T>(fn: (signal: AbortSignal) => Promise<T>, deps: DependencyList, opts: { pollMs?: number } = {}): AsyncState<T> {
  const [state, setState] = useState<Omit<AsyncState<T>, 'reload'>>({ data: undefined, error: null, loading: true, updatedAt: null, failures: 0 });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const ctrl = useRef<AbortController | null>(null);

  const run = useCallback(() => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    setState((s) => ({ ...s, loading: true }));
    fnRef
      .current(c.signal)
      .then((data) => {
        if (!c.signal.aborted) setState({ data, error: null, loading: false, updatedAt: new Date(), failures: 0 });
      })
      .catch((error) => {
        if (c.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return;
        setState((s) => ({ ...s, error, loading: false, failures: s.failures + 1 }));
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    run();
    return () => ctrl.current?.abort();
  }, [run]);

  // Poll while the tab is visible (spec 07: dashboards refresh every 60 s).
  useEffect(() => {
    if (!opts.pollMs) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') run();
    }, opts.pollMs);
    return () => window.clearInterval(t);
  }, [run, opts.pollMs]);

  return { ...state, reload: run };
}

/** "Updated hh:mm ⟳" label; amber when automatic refresh failed twice in a row (spec 07 §7.3). */
export function UpdatedLabel({ at, failures = 0, loading, onRefresh }: { at: Date | null; failures?: number; loading?: boolean; onRefresh?: () => void }) {
  const { time } = useCampusTime();
  const stale = failures >= 2;
  return (
    <span className={cx('ui-updated', stale && 'ui-updated--stale')} title={stale ? 'Automatic refresh is failing' : undefined}>
      {at ? `Updated ${time(at)}` : 'Not loaded yet'}
      {stale ? ' · refresh failing' : ''}
      {onRefresh ? (
        <Button size="sm" variant="ghost" onClick={onRefresh} loading={loading} aria-label="Refresh">
          ⟳ Refresh
        </Button>
      ) : null}
    </span>
  );
}

// ───────── misc ─────────

/** Truncate with the full text on hover / focus. */
export function Truncate({ text, max = 80 }: { text: string | null | undefined; max?: number }) {
  if (!text) return <span className="ui-muted">—</span>;
  if (text.length <= max) return <>{text}</>;
  return (
    <span title={text} tabIndex={0} className="ui-truncate">
      {text.slice(0, max - 1)}…
    </span>
  );
}

export function KeyValue({ items }: { items: Array<[ReactNode, ReactNode]> }) {
  return (
    <dl className="ui-kv">
      {items.map(([k, v], i) => (
        <div key={i} className="ui-kv__row">
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 403 page body (also used by the shell for guarded routes). */
export function ForbiddenPage() {
  const { me } = useAuth();
  return (
    <div className="ui-full-state">
      <EmptyState icon="⛔" title="You don't have access to this page" action={<LinkButton to={me?.landingPath ?? '/'} variant="primary">Go to my home page</LinkButton>} />
    </div>
  );
}

export function NotFoundPage() {
  const { me } = useAuth();
  return (
    <div className="ui-full-state">
      <EmptyState icon="?" title="Page not found" action={<LinkButton to={me?.landingPath ?? '/'}>Go to my home page</LinkButton>} />
    </div>
  );
}
