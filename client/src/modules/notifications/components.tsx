// Reusable M6 UI: nav badge, alert banner and list (M5's security desk may import these).
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../core/auth';
import { errorMessage } from '../../core/api';
import type { AlertDto } from './api';
import { useAlertCount, useAlerts } from './hooks';
import './notifications.css';

/** Nav badge: unacknowledged overstay alert count (hidden when 0). */
export function OverstayBadge() {
  const count = useAlertCount();
  if (!count) return null;
  return (
    <span className="ntf-badge" role="status" aria-label={`${count} unacknowledged overstay alert${count === 1 ? '' : 's'}`}>
      {count > 99 ? '99+' : count}
    </span>
  );
}

export function formatClock(iso: string | null, tz: string): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));
}

export function AlertCard({ alert, onAcknowledge }: { alert: AlertDto; onAcknowledge?: (id: string) => Promise<void> }) {
  const { timezone } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = alert.resolvedAt ? 'resolved' : alert.acknowledgedAt ? 'acknowledged' : 'open';
  return (
    <li className={`ntf-alert ntf-alert--${state}`}>
      <div className="ntf-alert__main">
        <div className="ntf-alert__title">
          <span className="ntf-alert__flag" aria-hidden="true">
            ⚑
          </span>
          {alert.candidateName ?? 'Candidate'} — still on campus
        </div>
        <div className="ntf-alert__meta">
          {alert.minutesSinceCompletion !== null ? <strong>{alert.minutesSinceCompletion} min since interview completed</strong> : null}
          <span>Checked in {formatClock(alert.checkedInAt, timezone)}</span>
          <span>Completed {formatClock(alert.completedAt, timezone)}</span>
          <span>Alert {formatClock(alert.createdAt, timezone)}</span>
        </div>
        {state === 'acknowledged' ? (
          <div className="ntf-alert__status">
            Acknowledged {formatClock(alert.acknowledgedAt, timezone)}
            {alert.acknowledgedByName ? ` by ${alert.acknowledgedByName}` : ''} — still on campus until checked out
          </div>
        ) : null}
        {state === 'resolved' ? <div className="ntf-alert__status">Checked out {formatClock(alert.resolvedAt, timezone)}</div> : null}
        {error ? <div className="ntf-error">{error}</div> : null}
      </div>
      {state === 'open' && onAcknowledge ? (
        <button
          type="button"
          className="ntf-btn ntf-btn--primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await onAcknowledge(alert.id);
            } catch (err) {
              setError(errorMessage(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Acknowledging…' : 'Acknowledge'}
        </button>
      ) : null}
    </li>
  );
}

/** Persistent banner for security screens: shows open overstay alerts until acknowledged or checked out. */
export function OverstayAlertBanner({ linkTo = '/security/alerts' }: { linkTo?: string }) {
  const { alerts, acknowledge } = useAlerts('open');
  const open = alerts.filter((a) => a.open);
  if (open.length === 0) return null;
  return (
    <section className="ntf-banner" role="alert" aria-live="assertive">
      <div className="ntf-banner__head">
        <strong>
          {open.length} candidate{open.length === 1 ? '' : 's'} still on campus after their interview
        </strong>
        <Link to={linkTo}>View all alerts</Link>
      </div>
      <ul className="ntf-alert-list">
        {open.slice(0, 3).map((a) => (
          <AlertCard key={a.id} alert={a} onAcknowledge={acknowledge} />
        ))}
      </ul>
    </section>
  );
}
