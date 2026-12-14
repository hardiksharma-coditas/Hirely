// T5.1 — Today: search today's scheduled candidates (spec 05 §5.2).
import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { CandidateState } from '../../../../shared/enums';
import { errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import { REASON_LABELS, securityApi, type TodayItem } from './api';
import { SecurityTopBar, StatePill, Thumb, Toast } from './components';
import { useVisiblePolling } from './hooks';
import { hhmm } from './time';

const FILTERS: Array<{ label: string; state?: CandidateState }> = [
  { label: 'All' },
  { label: 'Expected', state: 'SCHEDULED' },
  { label: 'On campus', state: 'CHECKED_IN' },
  { label: 'Done', state: 'INTERVIEW_COMPLETE' },
  { label: 'Out', state: 'CHECKED_OUT' },
  { label: 'Rejected', state: 'REJECTED_AT_GATE' },
];

export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function TodayPage() {
  const auth = useAuth();
  const tz = auth.timezone;
  const location = useLocation();
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CandidateState | undefined>(undefined);
  const q = useDebounced(query, 300);
  const [items, setItems] = useState<TodayItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [toast, setToast] = useState<string | null>((location.state as { toast?: string } | null)?.toast ?? null);

  useEffect(() => {
    // Consume the toast so a reload doesn't show it again.
    if ((location.state as { toast?: string } | null)?.toast) navigate(location.pathname, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const tooShort = q.trim().length === 1;

  const load = useCallback(async () => {
    if (tooShort) return;
    setLoading(true);
    try {
      const r = await securityApi.today(q, filter);
      setItems(r.items);
      setError(null);
      setUpdatedAt(Date.now());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [q, filter, tooShort]);

  const refresh = useVisiblePolling(load, undefined, !tooShort, `${q}|${filter ?? ""}`);

  return (
    <div className="sec-page">
      <SecurityTopBar title="Today" updatedAt={updatedAt} onRefresh={refresh} refreshing={loading} />
      <Toast message={toast} onDone={() => setToast(null)} />
      <div className="sec-search">
        <label htmlFor="sec-search-input" className="sec-visually-hidden">
          Search today's candidates
        </label>
        <input
          id="sec-search-input"
          type="search"
          inputMode="search"
          autoComplete="off"
          placeholder="🔍 Name, email, last 4 of phone"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="sec-chips" role="group" aria-label="Filter by state">
        {FILTERS.map((f) => (
          <button key={f.label} type="button" className={`sec-chip ${filter === f.state ? 'sec-chip-on' : ''}`} aria-pressed={filter === f.state} onClick={() => setFilter(f.state)}>
            {f.label}
          </button>
        ))}
      </div>
      {tooShort && <p className="sec-hint">Type at least 2 characters.</p>}
      {error && (
        <div className="sec-banner sec-banner-red" role="alert">
          {error}
        </div>
      )}
      {items === null && !error ? (
        <p className="sec-hint">Loading…</p>
      ) : items && items.length === 0 ? (
        <p className="sec-empty">No scheduled candidate matches. If the candidate says they have an interview today, contact HR.</p>
      ) : (
        <ul className="sec-list">
          {items?.map((it) => <TodayRow key={it.candidateId} item={it} tz={tz} />)}
        </ul>
      )}
    </div>
  );
}

function TodayRow({ item, tz }: { item: TodayItem; tz: string }) {
  const first = item.rounds[0];
  const action =
    item.derivedState === 'SCHEDULED' || item.derivedState === 'UNSCHEDULED'
      ? { label: 'Verify ›', to: `/security/verify/${item.candidateId}`, primary: true }
      : item.derivedState === 'REJECTED_AT_GATE'
        ? { label: 'Re-verify ›', to: `/security/verify/${item.candidateId}`, primary: true }
        : item.derivedState === 'CHECKED_IN'
          ? { label: 'View', to: '/security/on-campus', primary: false }
          : item.derivedState === 'INTERVIEW_COMPLETE'
            ? { label: 'View', to: '/security/done', primary: false }
            : { label: 'View', to: `/security/verify/${item.candidateId}`, primary: false };
  return (
    <li className="sec-card">
      <Thumb url={item.thumbnailUrl} purged={item.thumbnailPurged} name={item.name} />
      <div className="sec-card-main">
        <div className="sec-card-line">
          <strong className="sec-name">{item.name}</strong>
          {first && (
            <span className="sec-muted">
              {hhmm(first.start, tz)} R{first.roundNumber} · {first.interviewerName}
              {item.rounds.length > 1 ? ` +${item.rounds.length - 1}` : ''}
            </span>
          )}
        </div>
        <div className="sec-card-line">
          <span className="sec-muted">
            {item.position} · {item.phoneMasked}
          </span>
        </div>
        <div className="sec-card-line">
          <StatePill state={item.derivedState} />
          {item.lastVerification?.decision === 'REJECTED' && (
            <span className="sec-warn-text">
              ⚠ Rejected {hhmm(item.lastVerification.at, tz)}
              {item.lastVerification.reasonCode ? ` (${REASON_LABELS[item.lastVerification.reasonCode]})` : ''}
            </span>
          )}
        </div>
      </div>
      <Link to={action.to} className={`sec-btn ${action.primary ? 'sec-btn-primary' : ''}`}>
        {action.label}
      </Link>
    </li>
  );
}
