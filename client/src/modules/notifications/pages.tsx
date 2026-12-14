// M6 pages: security alerts, admin job runs, HR dev email outbox.
import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../core/auth';
import { errorMessage } from '../../core/api';
import { jobsApi, outboxApi, type JobsOverview, type OutboxDetail, type OutboxItem } from './api';
import { AlertCard } from './components';
import { useAlerts } from './hooks';
import './notifications.css';

function formatDateTime(iso: string | null, tz: string): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
}

export function SecurityAlertsPage() {
  const [showAll, setShowAll] = useState(false);
  const { alerts, loading, error, acknowledge, refresh } = useAlerts(showAll ? 'all' : 'open');
  const open = alerts.filter((a) => a.open);
  const others = alerts.filter((a) => !a.open);
  return (
    <div className="ntf-page">
      <header className="ntf-page__head">
        <h1>Overstay alerts</h1>
        <div className="ntf-page__actions">
          <label className="ntf-toggle">
            <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Show acknowledged / resolved (last 24 h)
          </label>
          <button type="button" className="ntf-btn" onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
      </header>
      <p className="ntf-hint">Candidates whose interview finished more than the overstay threshold ago and who have not checked out. Updates every 15 seconds.</p>
      {error ? <div className="ntf-error">{error}</div> : null}
      {loading ? <div className="ntf-empty">Loading…</div> : null}
      {!loading && open.length === 0 ? <div className="ntf-empty">No open overstay alerts.</div> : null}
      {open.length > 0 ? (
        <ul className="ntf-alert-list" aria-label="Open alerts">
          {open.map((a) => (
            <AlertCard key={a.id} alert={a} onAcknowledge={acknowledge} />
          ))}
        </ul>
      ) : null}
      {showAll && others.length > 0 ? (
        <>
          <h2 className="ntf-subhead">Earlier</h2>
          <ul className="ntf-alert-list" aria-label="Earlier alerts">
            {others.map((a) => (
              <AlertCard key={a.id} alert={a} />
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

const JOBS = ['overstay', 'purge', 'dispatcher', 'sender'] as const;

export function JobsPage() {
  const { timezone } = useAuth();
  const [data, setData] = useState<JobsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await jobsApi.overview());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <div className="ntf-page">
      <header className="ntf-page__head">
        <h1>Background jobs</h1>
        <button type="button" className="ntf-btn" onClick={() => void load()}>
          Refresh
        </button>
      </header>
      {error ? <div className="ntf-error">{error}</div> : null}
      {message ? <div className="ntf-info">{message}</div> : null}
      {data ? (
        <>
          <div className="ntf-stats">
            <div>
              <h2 className="ntf-subhead">Emails</h2>
              {Object.keys(data.notifications).length === 0 ? <span className="ntf-hint">None yet</span> : null}
              {Object.entries(data.notifications).map(([k, v]) => (
                <span key={k} className={`ntf-chip ntf-chip--${k.toLowerCase()}`}>
                  {k} {v}
                </span>
              ))}
            </div>
            <div>
              <h2 className="ntf-subhead">Domain events</h2>
              {Object.entries(data.events).map(([k, v]) => (
                <span key={k} className={`ntf-chip ntf-chip--${k.toLowerCase()}`}>
                  {k} {v}
                </span>
              ))}
            </div>
          </div>
          {data.runEndpointEnabled ? (
            <div className="ntf-page__actions">
              {JOBS.map((j) => (
                <button
                  key={j}
                  type="button"
                  className="ntf-btn"
                  disabled={busy !== null}
                  onClick={async () => {
                    setBusy(j);
                    setMessage(null);
                    try {
                      const r = await jobsApi.run(j);
                      setMessage(r.skipped ? `${j}: skipped (another run holds the lock)` : `${j}: ${r.status} ${JSON.stringify(r.counts ?? {})}`);
                      await load();
                    } catch (err) {
                      setError(errorMessage(err));
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  Run {j} now
                </button>
              ))}
            </div>
          ) : null}
          <table className="ntf-table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Started</th>
                <th>Status</th>
                <th>Counts</th>
                <th>Error</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.map((r) => (
                <tr key={r.id}>
                  <td>{r.job_name}</td>
                  <td>{formatDateTime(r.started_at, timezone)}</td>
                  <td>
                    <span className={`ntf-chip ntf-chip--${r.status.toLowerCase()}`}>{r.status}</span>
                  </td>
                  <td className="ntf-mono">{Object.entries(r.counts).map(([k, v]) => `${k}: ${v}`).join(', ')}</td>
                  <td>{r.error ?? ''}</td>
                </tr>
              ))}
              {data.runs.length === 0 ? (
                <tr>
                  <td colSpan={5} className="ntf-hint">
                    No runs recorded yet.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </>
      ) : null}
    </div>
  );
}

export function EmailOutboxPage() {
  const { timezone } = useAuth();
  const [items, setItems] = useState<OutboxItem[] | null>(null);
  const [selected, setSelected] = useState<OutboxDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setItems(await outboxApi.list());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <div className="ntf-page">
      <header className="ntf-page__head">
        <h1>Email outbox (development)</h1>
        <button type="button" className="ntf-btn" onClick={() => void load()}>
          Refresh
        </button>
      </header>
      <p className="ntf-hint">Emails the system has queued or sent. In development they are written to the local outbox folder instead of being delivered.</p>
      {error ? <div className="ntf-error">{error}</div> : null}
      <div className="ntf-outbox">
        <table className="ntf-table">
          <thead>
            <tr>
              <th>Queued</th>
              <th>To</th>
              <th>Subject</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {(items ?? []).map((m) => (
              <tr
                key={m.id}
                className={selected?.id === m.id ? 'is-selected' : ''}
                onClick={async () => {
                  try {
                    setSelected(await outboxApi.get(m.id));
                  } catch (err) {
                    setError(errorMessage(err));
                  }
                }}
              >
                <td>{formatDateTime(m.createdAt, timezone)}</td>
                <td>{m.recipient}</td>
                <td>
                  {m.subject}
                  {m.hasIcs ? <span className="ntf-chip">.ics {m.icsMethod}</span> : null}
                </td>
                <td>
                  <span className={`ntf-chip ntf-chip--${m.status.toLowerCase()}`}>{m.status}</span>
                  {m.lastError ? <div className="ntf-hint">{m.lastError}</div> : null}
                </td>
              </tr>
            ))}
            {items && items.length === 0 ? (
              <tr>
                <td colSpan={4} className="ntf-hint">
                  No emails yet.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {selected ? (
          <article className="ntf-preview" aria-label="Email preview">
            <h2>{selected.subject}</h2>
            <div className="ntf-hint">To: {selected.recipient}</div>
            <pre>{selected.text}</pre>
            {selected.ics ? (
              <>
                <h3>Calendar attachment</h3>
                <pre className="ntf-mono">{selected.ics}</pre>
              </>
            ) : null}
          </article>
        ) : null}
      </div>
    </div>
  );
}
