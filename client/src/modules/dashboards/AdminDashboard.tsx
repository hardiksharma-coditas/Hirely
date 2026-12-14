// Admin dashboard (T7.2, spec 07 §5): ops counts, users, settings, system health, recent audit activity.
// Counts only — no candidate PII (D8). Refreshes every 60 s.
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ROLES } from '../../../../shared/enums';
import { api } from '../../core/api';
import { useAuth } from '../../core/auth';
import {
  Alert,
  AsyncBlock,
  Card,
  DateTime,
  EmptyState,
  ErrorState,
  KeyValue,
  LinkButton,
  PageHeader,
  ROLE_LABELS,
  RoleBadge,
  Skeleton,
  StatTile,
  StatusChip,
  Table,
  TileRow,
  UpdatedLabel,
  useAsync,
} from '../../app/ui';
import { AuditDetailDrawer, auditColumns } from './AuditLogPage';
import { REFRESH_MS } from './HrDashboard';
import { linkIfAllowed } from './links';
import type { AdminSummary, AuditListResponse } from './types';

function MaybeLink({ to, children }: { to: string | null; children: ReactNode }) {
  return to ? <Link to={to}>{children}</Link> : <>{children}</>;
}

export function AdminDashboard() {
  const { can } = useAuth();
  const summary = useAsync((signal) => api.get<AdminSummary>('/dashboard/admin/summary', { signal }), [], { pollMs: REFRESH_MS });
  const recent = useAsync((signal) => api.get<AuditListResponse>('/audit-logs', { query: { limit: 10 }, signal }), [], { pollMs: REFRESH_MS });
  const [selected, setSelected] = useState<string | null>(null);
  const usersLink = (q = '') => linkIfAllowed(`/admin/users${q}`, can);
  const settingsLink = linkIfAllowed('/admin/settings', can);
  const auditLink = (q = '') => linkIfAllowed(`/admin/audit${q}`, can);
  const failures = Math.max(summary.failures, recent.failures);

  const s = summary.data;
  return (
    <div className="dash">
      <PageHeader
        title="Admin Dashboard"
        actions={
          <UpdatedLabel
            at={summary.updatedAt}
            failures={failures}
            loading={summary.loading}
            onRefresh={() => {
              summary.reload();
              recent.reload();
            }}
          />
        }
      />

      <section aria-label="Operations today">
        <h2 className="dash-section-title">Ops today</h2>
        {s === undefined && summary.error ? (
          <ErrorState title="Couldn't load the summary" error={summary.error} onRetry={summary.reload} />
        ) : (
          <TileRow>
            <StatTile label="Rounds" value={s?.ops.rounds_today ?? '…'} to={auditLink('?action=ROUND_BOOKED') ?? undefined} />
            <StatTile label="Candidates" value={s?.ops.candidates_today ?? '…'} />
            <StatTile label="On campus" value={s?.ops.on_campus_now ?? '…'} tone="info" />
            <StatTile label="Done, still here" value={s?.ops.done_still_on_campus ?? '…'} tone="warning" />
            <StatTile label="Overstay alerted" value={s?.ops.overstay_alerted_open ?? '…'} tone={s && s.ops.overstay_alerted_open > 0 ? 'danger' : 'neutral'} to={auditLink('?action=OVERSTAY_ALERT_RAISED') ?? undefined} />
            <StatTile
              label="Gate rejections"
              value={s ? `${s.ops.gate_rejections_today} today` : '…'}
              hint={s ? `${s.ops.gate_rejections_7d} in 7 days` : undefined}
              tone={s && s.ops.gate_rejections_today > 0 ? 'danger' : 'neutral'}
              to={auditLink('?action=VERIFICATION_REJECTED') ?? undefined}
            />
          </TileRow>
        )}
      </section>

      <div className="ui-grid-2 dash-gap">
        <Card title="Users" actions={usersLink() ? <LinkButton to={usersLink()!} size="sm">Manage →</LinkButton> : null}>
          {s === undefined ? (
            summary.error ? <ErrorState title="Couldn't load users" onRetry={summary.reload} /> : <Skeleton lines={5} />
          ) : (
            <>
              <Table
                dense
                caption="Users by role"
                rows={ROLES.map((r) => ({ role: r, ...s.users.by_role[r] }))}
                rowKey={(r) => r.role}
                columns={[
                  { key: 'role', header: 'Role', render: (r) => <MaybeLink to={usersLink(`?role=${r.role}`)}>{ROLE_LABELS[r.role]}</MaybeLink> },
                  { key: 'active', header: 'Active', render: (r) => r.active },
                  { key: 'inactive', header: 'Inactive', render: (r) => r.inactive },
                ]}
              />
              <p className="ui-muted dash-small" style={{ marginTop: 8 }}>
                {s.users.total_active} active · {s.users.total_inactive} inactive
              </p>
              <h3 className="dash-subtitle">Recently added</h3>
              {s.users.recent.length === 0 ? (
                <EmptyState title="No users yet" />
              ) : (
                <ul className="dash-list">
                  {s.users.recent.map((u) => (
                    <li key={u.id}>
                      <span>
                        {u.name} <RoleBadge role={u.role} /> {!u.active ? <StatusChip>inactive</StatusChip> : null}
                      </span>
                      <span className="ui-muted dash-small">
                        <DateTime value={u.created_at} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </Card>

        <Card title="Settings" actions={settingsLink ? <LinkButton to={settingsLink} size="sm">Edit →</LinkButton> : null}>
          {s === undefined ? (
            summary.error ? <ErrorState title="Couldn't load settings" onRetry={summary.reload} /> : <Skeleton lines={5} />
          ) : s.settings === null ? (
            <Alert tone="warning" title="Settings not configured">
              {settingsLink ? <Link to={settingsLink}>Open settings</Link> : 'Ask an administrator to configure the system.'}
            </Alert>
          ) : (
            <>
              <KeyValue
                items={[
                  ['Overstay threshold', `${s.settings.overstay_threshold_minutes} min`],
                  ['Retention', `${s.settings.retention_days} days`],
                  ['Email sender', s.settings.email_sender ? `${s.settings.email_sender_name} <${s.settings.email_sender}>` : <span className="ui-muted">Not set</span>],
                  ['Timezone', s.settings.timezone],
                  ['Campus', s.settings.campus_name],
                ]}
              />
              <p className="ui-muted dash-small" style={{ marginTop: 8 }}>
                Last changed <DateTime value={s.settings.updated_at} />
                {s.settings.updated_by?.name ? ` by ${s.settings.updated_by.name}` : ''}
              </p>
            </>
          )}
        </Card>
      </div>

      <Card
        title="System"
        actions={auditLink() ? <LinkButton to={auditLink()!} size="sm">Open log →</LinkButton> : null}
        className="dash-gap"
      >
        {s ? (
          <p className={s.ops.last_purge_stale ? 'dash-stale' : undefined}>
            {s.ops.last_purge_run_at ? (
              <>
                Last retention purge <DateTime value={s.ops.last_purge_run_at} />
                {s.ops.last_purge_files_deleted !== null ? ` · ${s.ops.last_purge_files_deleted} files deleted` : ''}
                {s.ops.last_purge_stale ? ' · more than 26 h ago' : ''}
              </>
            ) : (
              <>Last retention purge: never run</>
            )}
          </p>
        ) : (
          <Skeleton lines={1} />
        )}
        <h3 className="dash-subtitle">Recent audit activity</h3>
        <AsyncBlock state={recent} errorTitle="Couldn't load recent activity" isEmpty={(d) => d.items.length === 0} empty={<EmptyState title="No audit entries in the last 7 days" />}>
          {(d) => <Table dense columns={auditColumns()} rows={d.items} rowKey={(r) => r.id} onRowClick={(r) => setSelected(r.id)} caption="Recent audit activity" />}
        </AsyncBlock>
      </Card>
      <AuditDetailDrawer id={selected} onClose={() => setSelected(null)} />
    </div>
  );
}
