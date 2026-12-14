// Candidate list (T3.7 — spec 03 §5.1).
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CANDIDATE_STATES, type CandidateState } from '../../../../shared/enums';
import { useAuth } from '../../core/auth';
import { candidatesApi, type CandidateList } from './api';
import { ErrorBox, formatDateTime, STATUS_LABELS, StatusBadge } from './ui';

const PAGE_SIZE = 25;

export function CandidateListPage() {
  const { timezone } = useAuth();
  const [params, setParams] = useSearchParams();
  const bookSlot = params.get('bookSlot');
  const [q, setQ] = useState(params.get('q') ?? '');
  const [statuses, setStatuses] = useState<CandidateState[]>(params.getAll('status') as CandidateState[]);
  const [position, setPosition] = useState(params.get('position') ?? '');
  const [from, setFrom] = useState(params.get('roundDateFrom') ?? '');
  const [to, setTo] = useState(params.get('roundDateTo') ?? '');
  const [sort, setSort] = useState(params.get('sort') ?? 'nextRound');
  const [page, setPage] = useState(Number(params.get('page') ?? 1) || 1);
  const [data, setData] = useState<CandidateList | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      setLoading(true);
      candidatesApi
        .list({ q: q || undefined, status: statuses, position: position || undefined, roundDateFrom: from || undefined, roundDateTo: to || undefined, sort, page, pageSize: PAGE_SIZE })
        .then((d) => (setData(d), setError(null)))
        .catch(setError)
        .finally(() => setLoading(false));
      const next = new URLSearchParams();
      if (q) next.set('q', q);
      statuses.forEach((s) => next.append('status', s));
      if (position) next.set('position', position);
      if (from) next.set('roundDateFrom', from);
      if (to) next.set('roundDateTo', to);
      if (sort !== 'nextRound') next.set('sort', sort);
      if (page > 1) next.set('page', String(page));
      if (bookSlot) next.set('bookSlot', bookSlot);
      setParams(next, { replace: true });
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, statuses, position, from, to, sort, page]);

  const toggleStatus = (s: CandidateState) => {
    setPage(1);
    setStatuses((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));
  };
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;

  return (
    <div className="m3-page">
      <div className="m3-page-head">
        <h1>Candidates</h1>
        <Link to="/candidates/new" className="m3-btn m3-btn--primary">
          New candidate
        </Link>
      </div>
      {bookSlot ? <div className="m3-info">Choose a candidate to book into the selected slot.</div> : null}
      <div className="m3-card m3-filters">
        <input
          type="search"
          aria-label="Search candidates"
          placeholder="Search name, email or phone"
          value={q}
          onChange={(e) => (setQ(e.target.value), setPage(1))}
        />
        <input aria-label="Position" placeholder="Position" value={position} onChange={(e) => (setPosition(e.target.value), setPage(1))} />
        <label className="m3-inline">
          Next round from <input type="date" value={from} onChange={(e) => (setFrom(e.target.value), setPage(1))} />
        </label>
        <label className="m3-inline">
          to <input type="date" value={to} onChange={(e) => (setTo(e.target.value), setPage(1))} />
        </label>
        <label className="m3-inline">
          Sort
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="nextRound">Next round</option>
            <option value="name">Name</option>
            <option value="createdAt">Newest</option>
          </select>
        </label>
        <div className="m3-chips" role="group" aria-label="Status filter">
          {CANDIDATE_STATES.map((s) => (
            <button
              type="button"
              key={s}
              className={`m3-chip ${statuses.includes(s) ? 'm3-chip--on' : ''}`}
              aria-pressed={statuses.includes(s)}
              onClick={() => toggleStatus(s)}
            >
              {STATUS_LABELS[s]}
            </button>
          ))}
        </div>
      </div>
      <ErrorBox error={error} />
      <div className="m3-card m3-table-wrap">
        <table className="m3-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Position</th>
              <th>Status</th>
              <th>Next round</th>
              <th>Rounds</th>
              <th aria-label="Gate rejection" />
            </tr>
          </thead>
          <tbody>
            {data?.items.map((c) => (
              <tr key={c.id}>
                <td>
                  <Link to={`/candidates/${c.id}${bookSlot ? `?bookSlot=${encodeURIComponent(bookSlot)}` : ''}`}>{c.name}</Link>
                  <div className="m3-muted">{c.email}</div>
                </td>
                <td>{c.position}</td>
                <td>
                  <StatusBadge status={c.status} />
                </td>
                <td>
                  {c.nextRound ? (
                    <>
                      Round {c.nextRound.roundNumber} · {formatDateTime(c.nextRound.start, timezone)}
                      <div className="m3-muted">{c.nextRound.interviewerName}</div>
                    </>
                  ) : (
                    <span className="m3-muted">—</span>
                  )}
                </td>
                <td title="completed / active">
                  {c.roundsCompleted} / {c.roundsActive}
                </td>
                <td>{c.hasGateRejection ? <span title="Rejected at the gate before" aria-label="Gate rejection" className="m3-flag">⛔</span> : null}</td>
              </tr>
            ))}
            {data && data.items.length === 0 ? (
              <tr>
                <td colSpan={6} className="m3-empty">
                  No candidates match.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {loading && !data ? <div className="m3-muted">Loading…</div> : null}
      </div>
      {data && pages > 1 ? (
        <div className="m3-pager">
          <button type="button" className="m3-btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Previous
          </button>
          <span>
            Page {page} of {pages} · {data.total} candidates
          </span>
          <button type="button" className="m3-btn" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            Next
          </button>
        </div>
      ) : null}
    </div>
  );
}
