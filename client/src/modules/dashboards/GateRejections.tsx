// Gate rejections: the dashboard widget table and the full paginated list (/hr/gate-rejections).
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { campusDate, zonedTimeToUtc } from '../../../../shared/time';
import { api } from '../../core/api';
import { useAuth } from '../../core/auth';
import { AsyncBlock, Button, Card, DateTime, EmptyState, Field, PageHeader, Pager, StatusChip, Table, Truncate, useAsync, type Column } from '../../app/ui';
import { linkIfAllowed } from './links';
import { RejectionFilesModal } from './RejectionFilesModal';
import type { GateRejection, GateRejectionsResponse } from './types';

export function CandidateName({ id, name }: { id: string; name: string }) {
  const { can } = useAuth();
  const to = linkIfAllowed(`/candidates/${id}`, can);
  return to ? <Link to={to}>{name}</Link> : <>{name}</>;
}

export function GateRejectionsTable({ items, onView, compact }: { items: GateRejection[]; onView: (r: GateRejection) => void; compact?: boolean }) {
  const { timezone } = useAuth();
  const today = campusDate(new Date(), timezone);
  const columns: Column<GateRejection>[] = [
    {
      key: 'time',
      header: 'Time',
      render: (r) => (
        <span className="dash-nowrap">
          <DateTime value={r.timestamp} />
          {campusDate(r.timestamp, timezone) === today ? (
            <>
              {' '}
              <StatusChip tone="info">Today</StatusChip>
            </>
          ) : null}
        </span>
      ),
      sortValue: compact ? undefined : (r) => r.timestamp,
    },
    {
      key: 'candidate',
      header: 'Candidate',
      render: (r) => (
        <>
          <CandidateName id={r.candidate.id} name={r.candidate.name} />
          {!compact ? <div className="ui-muted dash-small">{r.candidate.position}</div> : null}
        </>
      ),
    },
    { key: 'guard', header: 'Guard', render: (r) => r.guard.name },
    { key: 'reason', header: 'Reason', render: (r) => <Truncate text={r.reason} max={80} /> },
    {
      key: 'files',
      header: 'Files',
      render: (r) =>
        r.files_available ? (
          <Button size="sm" onClick={() => onView(r)} aria-label={`View images for ${r.candidate.name}`}>
            View
          </Button>
        ) : (
          <span className="ui-muted dash-small">
            Deleted per retention policy
            {r.files_purged_at ? (
              <>
                {' '}
                (<DateTime value={r.files_purged_at} />)
              </>
            ) : null}
          </span>
        ),
    },
  ];
  return <Table columns={columns} rows={items} rowKey={(r) => r.verification_id} dense={compact} caption="Gate rejections" initialSort={compact ? undefined : { key: 'time', dir: 'desc' }} />;
}

const toLocalInput = (iso: string, tz: string) => campusDate(iso, tz);

/** Full list with a date range and keyset pages. */
export function GateRejectionsPage() {
  const { timezone } = useAuth();
  const [params, setParams] = useSearchParams();
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const [stack, setStack] = useState<string[]>([]); // cursors of the pages we came through
  const cursor = stack[stack.length - 1];
  const [viewing, setViewing] = useState<GateRejection | null>(null);
  const [draft, setDraft] = useState({ from: from ? toLocalInput(from, timezone) : '', to: to ? toLocalInput(to, timezone) : '' });

  const state = useAsync(
    (signal) => api.get<GateRejectionsResponse>('/dashboard/hr/gate-rejections', { query: { from, to, cursor, limit: 25 }, signal }),
    [from, to, cursor],
  );

  function apply() {
    const next = new URLSearchParams();
    if (draft.from) next.set('from', zonedTimeToUtc(draft.from, timezone).toISOString());
    if (draft.to) {
      const [y, m, d] = draft.to.split('-').map(Number);
      const after = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
      next.set('to', zonedTimeToUtc(after, timezone).toISOString());
    }
    setStack([]);
    setParams(next);
  }

  return (
    <div>
      <PageHeader title="Gate rejections" subtitle="Every candidate turned away at the gate, newest first." back={{ to: '/hr', label: 'Dashboard' }} />
      <Card>
        <form
          className="ui-toolbar"
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
        >
          <Field label="From (date)">{(id) => <input id={id} type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} />}</Field>
          <Field label="To (date, inclusive)">{(id) => <input id={id} type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} />}</Field>
          <Button type="submit" variant="primary">
            Apply
          </Button>
          <Button
            onClick={() => {
              setDraft({ from: '', to: '' });
              setStack([]);
              setParams(new URLSearchParams());
            }}
          >
            Last 7 days
          </Button>
        </form>
        <AsyncBlock
          state={state}
          errorTitle="Couldn't load gate rejections"
          isEmpty={(d) => d.items.length === 0 && !cursor}
          empty={<EmptyState icon="✓" title="No gate rejections in this period" />}
          lines={6}
        >
          {(d) => (
            <>
              <GateRejectionsTable items={d.items} onView={setViewing} />
              <Pager
                info={`Showing ${d.items.length} ${d.items.length === 1 ? 'entry' : 'entries'}`}
                hasNewer={stack.length > 0}
                hasOlder={!!d.next_cursor}
                onNewer={() => setStack((s) => s.slice(0, -1))}
                onOlder={() => d.next_cursor && setStack((s) => [...s, d.next_cursor!])}
              />
            </>
          )}
        </AsyncBlock>
      </Card>
      <RejectionFilesModal rejection={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}
