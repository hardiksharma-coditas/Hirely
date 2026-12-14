// Audit log viewer (T7.3, spec 07 §6). Filters live in the URL (bookmarkable, Back works); keyset pages;
// detail drawer; CSV export (ADMIN only). HR has read-only access (OQ-7).
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { zonedParts, zonedTimeToUtc } from '../../../../shared/time';
import { api, ApiClientError, errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import {
  Alert,
  AsyncBlock,
  Button,
  Card,
  DateTime,
  Drawer,
  EmptyState,
  ErrorState,
  Field,
  KeyValue,
  Loading,
  PageHeader,
  Pager,
  RoleBadge,
  StatusChip,
  Table,
  useAsync,
  type Column,
} from '../../app/ui';
import { entityPath, linkIfAllowed } from './links';
import type { AuditFilterOptions, AuditItem, AuditListResponse } from './types';

const FILTER_KEYS = ['actor_id', 'action', 'entity_type', 'entity_id', 'from', 'to', 'limit'] as const;
const pad = (n: number) => String(n).padStart(2, '0');

/** UTC ISO → 'YYYY-MM-DDTHH:mm' in the campus timezone (for <input type="datetime-local">). */
export function isoToLocalInput(iso: string, tz: string): string {
  const p = zonedParts(iso, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

interface Draft {
  actor_id: string;
  action: string[];
  entity_type: string;
  entity_id: string;
  from: string; // local input value
  to: string;
}

function draftFrom(params: URLSearchParams, tz: string): Draft {
  return {
    actor_id: params.get('actor_id') ?? '',
    action: params.getAll('action'),
    entity_type: params.get('entity_type') ?? '',
    entity_id: params.get('entity_id') ?? '',
    from: params.get('from') ? isoToLocalInput(params.get('from')!, tz) : '',
    to: params.get('to') ? isoToLocalInput(params.get('to')!, tz) : '',
  };
}

export function ActorCell({ actor }: { actor: AuditItem['actor'] }) {
  if (!actor) return <span className="ui-muted">System</span>;
  return (
    <span>
      {actor.name ?? 'Unknown user'}
      {actor.role ? (
        <>
          {' '}
          <RoleBadge role={actor.role} />
        </>
      ) : null}
      {!actor.active ? <span className="ui-muted"> (inactive)</span> : null}
    </span>
  );
}

export function EntityCell({ entity }: { entity: AuditItem['entity'] }) {
  if (entity.label) return <span title={`${entity.type} #${entity.id ?? ''}`}>{entity.label}</span>;
  return (
    <span className="dash-mono">
      {entity.type}
      {entity.id ? ` #${entity.id.slice(0, 8)}` : ''}
    </span>
  );
}

export function auditColumns(): Column<AuditItem>[] {
  return [
    { key: 'time', header: 'Time (local)', render: (r) => <DateTime value={r.timestamp} /> },
    { key: 'actor', header: 'Actor (role)', render: (r) => <ActorCell actor={r.actor} /> },
    { key: 'action', header: 'Action', render: (r) => <span title={r.action}>{r.action_label}</span> },
    { key: 'entity', header: 'Entity', render: (r) => <EntityCell entity={r.entity} /> },
  ];
}

function validateDraft(d: Draft): string | null {
  if (d.entity_id && !d.entity_type) return 'Choose an entity type to filter by entity id.';
  if (d.from && d.to && d.from > d.to) return '"From" must be before "To".';
  if (d.from && d.to) {
    const days = (new Date(d.to).getTime() - new Date(d.from).getTime()) / 86_400_000;
    if (days > 366) return 'The date range can be at most 366 days.';
  }
  return null;
}

export function AuditLogPage() {
  const { timezone, can } = useAuth();
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState<Draft>(() => draftFrom(params, timezone));
  const [formError, setFormError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState<{ tone: 'danger' | 'success'; text: string } | null>(null);
  const canExport = can('audit.export');
  const key = params.toString();

  useEffect(() => setDraft(draftFrom(params, timezone)), [key, timezone]); // eslint-disable-line react-hooks/exhaustive-deps

  const options = useAsync((signal) => api.get<AuditFilterOptions>('/audit-logs/filters', { signal }), []);
  const list = useAsync(
    (signal) => {
      const query: Record<string, string | string[]> = {};
      for (const k of [...FILTER_KEYS, 'cursor'] as const) {
        const all = params.getAll(k);
        if (all.length) query[k] = k === 'action' ? all : all[all.length - 1];
      }
      return api.get<AuditListResponse>('/audit-logs', { query, signal });
    },
    [key],
  );

  // A stale/tampered cursor → back to the first page (spec 07 §10).
  useEffect(() => {
    if (list.error instanceof ApiClientError && list.error.status === 400 && params.get('cursor')) {
      const next = new URLSearchParams(params);
      next.delete('cursor');
      setParams(next, { replace: true });
    }
  }, [list.error]); // eslint-disable-line react-hooks/exhaustive-deps

  function toParams(d: Draft): URLSearchParams {
    const next = new URLSearchParams();
    if (d.actor_id) next.set('actor_id', d.actor_id);
    d.action.forEach((a) => next.append('action', a));
    if (d.entity_type) next.set('entity_type', d.entity_type);
    if (d.entity_id.trim()) next.set('entity_id', d.entity_id.trim());
    if (d.from) next.set('from', zonedTimeToUtc(d.from, timezone).toISOString());
    if (d.to) next.set('to', zonedTimeToUtc(d.to, timezone).toISOString());
    const limit = params.get('limit');
    if (limit) next.set('limit', limit);
    return next;
  }

  function apply(d: Draft = draft) {
    const err = validateDraft(d);
    setFormError(err);
    if (err) return;
    setExportMsg(null);
    setParams(toParams(d));
  }

  function quickRange(hours: number) {
    const now = new Date();
    const d = { ...draft, from: isoToLocalInput(new Date(now.getTime() - hours * 3_600_000).toISOString(), timezone), to: '' };
    setDraft(d);
    apply(d);
  }

  function page(cursor: string | null) {
    if (!cursor) return;
    const next = new URLSearchParams(params);
    next.set('cursor', cursor);
    setParams(next);
  }

  function filterEntity(type: string, id: string) {
    setSelected(null);
    const d: Draft = { actor_id: '', action: [], entity_type: type, entity_id: id, from: '', to: '' };
    setDraft(d);
    // Full history of the record: widest allowed range.
    const next = toParams(d);
    next.set('from', new Date(Date.now() - 365 * 86_400_000).toISOString());
    setParams(next);
  }

  async function exportCsv() {
    setExporting(true);
    setExportMsg(null);
    try {
      const q = new URLSearchParams(params);
      q.delete('cursor');
      q.delete('limit');
      const res = await fetch(`/api/audit-logs/export.csv?${q.toString()}`, { credentials: 'same-origin' });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (res.status === 422 && body?.error?.code === 'EXPORT_TOO_LARGE') {
          const n = Number(body.error.details?.count ?? 0).toLocaleString('en-IN');
          setExportMsg({ tone: 'danger', text: `${n} rows match; narrow the date range (max 50,000).` });
        } else setExportMsg({ tone: 'danger', text: body?.error?.message ?? `Export failed (${res.status}).` });
        return;
      }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'audit-log.csv';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportMsg({ tone: 'success', text: `Exported ${name}.` });
    } catch (err) {
      setExportMsg({ tone: 'danger', text: errorMessage(err) });
    } finally {
      setExporting(false);
    }
  }

  const opts = options.data;
  const actionLabel = useMemo(() => new Map(opts?.actions.map((a) => [a.code, a.label]) ?? []), [opts]);

  return (
    <div className="dash">
      <PageHeader
        title="Audit log"
        subtitle={canExport ? 'Every recorded action, newest first.' : 'Read-only view of recorded actions, newest first.'}
        actions={
          canExport ? (
            <Button onClick={exportCsv} loading={exporting}>
              Export CSV ⤓
            </Button>
          ) : null
        }
      />
      {exportMsg ? <Alert tone={exportMsg.tone}>{exportMsg.text}</Alert> : null}
      <Card className="dash-gap">
        <form
          className="dash-filters"
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
        >
          <Field label="Actor">
            {(id) => (
              <select id={id} value={draft.actor_id} onChange={(e) => setDraft({ ...draft, actor_id: e.target.value })}>
                <option value="">Any</option>
                <option value="SYSTEM">System (background jobs)</option>
                {opts?.actors.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} ({a.role}){a.active ? '' : ' (inactive)'}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Action" hint="Ctrl/Cmd-click to pick several">
            {(id) => (
              <select
                id={id}
                multiple
                size={4}
                value={draft.action}
                onChange={(e) => setDraft({ ...draft, action: Array.from(e.target.selectedOptions).map((o) => o.value) })}
              >
                {opts?.actions.map((a) => (
                  <option key={a.code} value={a.code}>
                    {a.label} — {a.code}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Entity type">
            {(id) => (
              <select id={id} value={draft.entity_type} onChange={(e) => setDraft({ ...draft, entity_type: e.target.value })}>
                <option value="">Any</option>
                {opts?.entity_types.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Entity id">
            {(id) => <input id={id} value={draft.entity_id} placeholder="e.g. 3f2c…" onChange={(e) => setDraft({ ...draft, entity_id: e.target.value })} />}
          </Field>
          <Field label="From" hint={draft.from ? undefined : 'Default: last 7 days'}>
            {(id) => <input id={id} type="datetime-local" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />}
          </Field>
          <Field label="To" hint={draft.to ? undefined : 'Default: now'}>
            {(id) => <input id={id} type="datetime-local" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />}
          </Field>
          <div className="dash-filters__actions">
            <span className="dash-quick" role="group" aria-label="Quick ranges">
              <Button size="sm" onClick={() => quickRange(24)}>
                Last 24h
              </Button>
              <Button size="sm" onClick={() => quickRange(24 * 7)}>
                7d
              </Button>
              <Button size="sm" onClick={() => quickRange(24 * 30)}>
                30d
              </Button>
            </span>
            <Button type="submit" variant="primary">
              Apply
            </Button>
            <Button
              onClick={() => {
                setFormError(null);
                setExportMsg(null);
                setParams(new URLSearchParams());
              }}
            >
              Reset
            </Button>
          </div>
        </form>
        {formError ? <Alert tone="danger">{formError}</Alert> : null}
        {options.error ? <ErrorState title="Couldn't load filter options" error={options.error} onRetry={options.reload} /> : null}
      </Card>

      <Card>
        <AsyncBlock
          state={list}
          errorTitle="Couldn't load the audit log"
          lines={8}
          isEmpty={(d) => d.items.length === 0}
          empty={
            <EmptyState icon="🔍" title="No audit entries match these filters" action={<Button onClick={() => setParams(new URLSearchParams())}>Reset filters</Button>} />
          }
        >
          {(d) => (
            <>
              <Table columns={auditColumns()} rows={d.items} rowKey={(r) => r.id} onRowClick={(r) => setSelected(r.id)} caption="Audit entries" />
              <Pager
                info={`Showing ${d.items.length} ${d.items.length === 1 ? 'entry' : 'entries'}`}
                hasNewer={!!d.prev_cursor}
                hasOlder={!!d.next_cursor}
                onNewer={() => page(d.prev_cursor)}
                onOlder={() => page(d.next_cursor)}
              >
                <label className="dash-check">
                  <span className="ui-visually-hidden">Rows per page</span>
                  <select
                    aria-label="Rows per page"
                    value={params.get('limit') ?? '50'}
                    onChange={(e) => {
                      const next = new URLSearchParams(params);
                      next.delete('cursor');
                      if (e.target.value === '50') next.delete('limit');
                      else next.set('limit', e.target.value);
                      setParams(next);
                    }}
                  >
                    {['25', '50', '100'].map((n) => (
                      <option key={n} value={n}>
                        {n} per page
                      </option>
                    ))}
                  </select>
                </label>
              </Pager>
            </>
          )}
        </AsyncBlock>
      </Card>

      <AuditDetailDrawer id={selected} onClose={() => setSelected(null)} onFilterEntity={filterEntity} actionLabel={actionLabel} />
    </div>
  );
}

function detailValue(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export function AuditDetailDrawer({
  id,
  onClose,
  onFilterEntity,
  actionLabel,
}: {
  id: string | null;
  onClose: () => void;
  onFilterEntity?: (type: string, id: string) => void;
  actionLabel?: Map<string, string>;
}) {
  const { can, timezone } = useAuth();
  const entry = useAsync((signal) => (id ? api.get<AuditItem>(`/audit-logs/${id}`, { signal }) : Promise.resolve(null)), [id]);
  const e = entry.data;
  const detailLink = e ? linkIfAllowed(entityPath(e.entity.type, e.entity.id) ?? (e.candidate_id && !e.redacted ? `/candidates/${e.candidate_id}` : ''), can) : null;
  return (
    <Drawer open={!!id} title="Audit entry" onClose={onClose}>
      {entry.loading && !e ? <Loading lines={6} /> : null}
      {entry.error ? <ErrorState title="Couldn't load this entry" error={entry.error} onRetry={entry.reload} /> : null}
      {e ? (
        <>
          <KeyValue
            items={[
              ['Local time', `${new Intl.DateTimeFormat('en-GB', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' }).format(new Date(e.timestamp))} (${timezone})`],
              ['UTC', <span className="dash-mono" key="u">{e.timestamp}</span>],
              [
                'Actor',
                e.actor ? (
                  <span key="a">
                    <ActorCell actor={e.actor} />
                    {e.actor.email ? <div className="ui-muted dash-small">{e.actor.email}</div> : null}
                    <div className="ui-muted dash-small">{e.actor.active ? 'Active' : 'Inactive'}</div>
                  </span>
                ) : (
                  'System'
                ),
              ],
              [
                'Action',
                <span key="ac">
                  {actionLabel?.get(e.action) ?? e.action_label} <code>{e.action}</code>
                </span>,
              ],
              ['Summary', e.summary],
              [
                'Entity',
                <span key="en">
                  <EntityCell entity={e.entity} /> <span className="ui-muted">({e.entity.type})</span>
                  {e.entity.id ? (
                    <div>
                      {onFilterEntity ? (
                        <button type="button" className="dash-linkbtn dash-mono" onClick={() => onFilterEntity(e.entity.type, e.entity.id!)} title="Show the full history of this record">
                          {e.entity.id}
                        </button>
                      ) : (
                        <span className="dash-mono">{e.entity.id}</span>
                      )}
                    </div>
                  ) : null}
                  {detailLink ? (
                    <div>
                      <Link to={detailLink}>Open record →</Link>
                    </div>
                  ) : null}
                </span>,
              ],
            ]}
          />
          {e.redacted ? (
            <p className="ui-muted dash-small" style={{ marginTop: 12 }}>
              <StatusChip>Candidate data hidden</StatusChip> Names and free text about candidates are not shown to your role.
            </p>
          ) : null}
          <h3 style={{ marginTop: 16 }}>Details</h3>
          {e.details && Object.keys(e.details).length ? (
            <KeyValue items={Object.entries(e.details).map(([k, v]) => [k, <span key={k} className="dash-pre">{detailValue(v)}</span>])} />
          ) : (
            <p className="ui-muted">No details recorded.</p>
          )}
        </>
      ) : null}
    </Drawer>
  );
}
