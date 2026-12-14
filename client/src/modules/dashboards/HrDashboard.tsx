// HR dashboard (T7.1, spec 07 §4): state tiles, today's schedule, recent gate rejections.
// Every widget loads and fails on its own; everything refreshes every 60 s while the tab is visible.
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { CandidateState } from '../../../../shared/enums';
import { campusDate, formatDate } from '../../../../shared/time';
import { api } from '../../core/api';
import { useAuth } from '../../core/auth';
import {
  AsyncBlock,
  Button,
  CANDIDATE_STATE_META,
  Card,
  DateTime,
  EmptyState,
  ErrorState,
  LinkButton,
  PageHeader,
  RoundStatusChip,
  StatTile,
  StateBadge,
  StatusChip,
  Table,
  TileRow,
  UpdatedLabel,
  useAsync,
  type Column,
} from '../../app/ui';
import { CandidateName, GateRejectionsTable } from './GateRejections';
import { linkIfAllowed } from './links';
import { RejectionFilesModal } from './RejectionFilesModal';
import type { CohortCandidate, GateRejection, GateRejectionsResponse, ScheduleRound, StateCountsResponse, TodayResponse } from './types';

export const REFRESH_MS = 60_000;
const TILE_ORDER: CandidateState[] = ['SCHEDULED', 'CHECKED_IN', 'INTERVIEW_COMPLETE', 'CHECKED_OUT', 'REJECTED_AT_GATE'];

function shiftDay(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function HrDashboard() {
  const { timezone, can } = useAuth();
  const [params, setParams] = useSearchParams();
  const today = campusDate(new Date(), timezone);
  const date = params.get('date') ?? today;
  const isToday = date === today;
  const [showCancelled, setShowCancelled] = useState(false);
  const [tile, setTile] = useState<CandidateState | null>(null);
  const [viewing, setViewing] = useState<GateRejection | null>(null);
  const dateParam = isToday ? undefined : date;

  const counts = useAsync((signal) => api.get<StateCountsResponse>('/dashboard/hr/candidate-states', { query: { date: dateParam }, signal }), [dateParam], { pollMs: REFRESH_MS });
  const schedule = useAsync(
    (signal) => api.get<TodayResponse>('/dashboard/hr/today', { query: { date: dateParam, include_cancelled: showCancelled }, signal }),
    [dateParam, showCancelled],
    { pollMs: REFRESH_MS },
  );
  const rejections = useAsync((signal) => api.get<GateRejectionsResponse>('/dashboard/hr/gate-rejections', { query: { limit: 10 }, signal }), [], { pollMs: REFRESH_MS });
  const tileList = useAsync(
    (signal) => (tile ? api.get<{ items: CohortCandidate[] }>('/dashboard/hr/candidates', { query: { date: dateParam, state: tile }, signal }) : Promise.resolve({ items: [] })),
    [tile, dateParam],
    { pollMs: tile ? REFRESH_MS : undefined },
  );

  const refreshAll = () => {
    counts.reload();
    schedule.reload();
    rejections.reload();
    if (tile) tileList.reload();
  };
  const updatedAt = [counts.updatedAt, schedule.updatedAt, rejections.updatedAt].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
  const failures = Math.max(counts.failures, schedule.failures, rejections.failures);
  const setDate = (d: string) => {
    const next = new URLSearchParams(params);
    if (d === today) next.delete('date');
    else next.set('date', d);
    setParams(next);
    setTile(null);
  };
  const bookLink = linkIfAllowed('/candidates', can);

  const scheduleColumns: Column<ScheduleRound>[] = [
    {
      key: 'time',
      header: 'Time',
      render: (r) => (
        <span className="dash-nowrap">
          <DateTime value={r.start_time} mode="time" />–<DateTime value={r.end_time} mode="time" />
        </span>
      ),
    },
    {
      key: 'candidate',
      header: 'Candidate',
      render: (r) => (
        <>
          <CandidateName id={r.candidate.id} name={r.candidate.name} />
          <div className="ui-muted dash-small">{r.candidate.position}</div>
        </>
      ),
    },
    { key: 'round', header: 'Round', render: (r) => `#${r.round_number}` },
    {
      key: 'interviewer',
      header: 'Interviewer',
      render: (r) => (
        <>
          {r.interviewer.name}
          {!r.interviewer.active ? (
            <>
              {' '}
              <StatusChip tone="neutral">inactive</StatusChip>
            </>
          ) : null}
        </>
      ),
    },
    { key: 'status', header: 'Round status', render: (r) => <RoundStatusChip status={r.round_status} result={r.result} /> },
    { key: 'state', header: 'Candidate state', render: (r) => <StateBadge state={r.candidate.derived_state} /> },
  ];

  const tileColumns: Column<CohortCandidate>[] = [
    { key: 'name', header: 'Candidate', render: (c) => <CandidateName id={c.id} name={c.name} />, sortValue: (c) => c.name.toLowerCase() },
    { key: 'position', header: 'Position', sortValue: (c) => c.position },
    { key: 'state', header: 'State', render: (c) => <StateBadge state={c.derived_state} /> },
    { key: 'next', header: 'Next round', render: (c) => <DateTime value={c.next_round_start} />, sortValue: (c) => c.next_round_start },
    { key: 'in', header: 'Checked in', render: (c) => <DateTime value={c.checked_in_at} />, sortValue: (c) => c.checked_in_at },
    { key: 'done', header: 'Completed', render: (c) => <DateTime value={c.completed_at} />, sortValue: (c) => c.completed_at },
  ];

  return (
    <div className="dash">
      <PageHeader
        title="HR Dashboard"
        subtitle={formatDate(`${date}T12:00:00Z`, 'UTC')}
        actions={
          <>
            <span className="dash-datenav" role="group" aria-label="Choose day">
              <Button size="sm" onClick={() => setDate(shiftDay(date, -1))} aria-label="Previous day">
                ◀
              </Button>
              <input type="date" aria-label="Day" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} />
              <Button size="sm" onClick={() => setDate(shiftDay(date, 1))} aria-label="Next day">
                ▶
              </Button>
              <Button size="sm" onClick={() => setDate(today)} disabled={isToday}>
                Today
              </Button>
            </span>
            <UpdatedLabel at={updatedAt} failures={failures} loading={counts.loading || schedule.loading} onRefresh={refreshAll} />
          </>
        }
      />

      <section aria-label="Candidate states">
        {counts.data === undefined && counts.error ? (
          <ErrorState title="Couldn't load candidate counts" error={counts.error} onRetry={counts.reload} />
        ) : counts.data === undefined ? (
          <TileRow>
            {TILE_ORDER.map((s) => (
              <StatTile key={s} label={CANDIDATE_STATE_META[s].label} value="…" tone={CANDIDATE_STATE_META[s].tone} />
            ))}
          </TileRow>
        ) : (
          <TileRow>
            {TILE_ORDER.map((s) => (
              <StatTile
                key={s}
                label={CANDIDATE_STATE_META[s].label}
                value={counts.data!.counts[s] ?? 0}
                tone={CANDIDATE_STATE_META[s].tone}
                active={tile === s}
                onClick={() => setTile(tile === s ? null : s)}
              />
            ))}
            {(counts.data.counts.UNSCHEDULED ?? 0) > 0 ? (
              <StatTile label="Unscheduled" value={counts.data.counts.UNSCHEDULED!} active={tile === 'UNSCHEDULED'} onClick={() => setTile(tile === 'UNSCHEDULED' ? null : 'UNSCHEDULED')} />
            ) : null}
          </TileRow>
        )}
      </section>

      {tile ? (
        <Card
          className="dash-gap"
          title={
            <>
              {CANDIDATE_STATE_META[tile].label} · {isToday ? "today's cohort" : date}
            </>
          }
          actions={
            <Button size="sm" variant="ghost" onClick={() => setTile(null)}>
              Close
            </Button>
          }
        >
          <AsyncBlock state={tileList} errorTitle="Couldn't load these candidates" isEmpty={(d) => d.items.length === 0} empty={<EmptyState title="No candidates in this state" />}>
            {(d) => <Table columns={tileColumns} rows={d.items} rowKey={(c) => c.id} dense caption="Candidates" />}
          </AsyncBlock>
        </Card>
      ) : null}

      <div className="ui-grid-2">
        <Card
          title={isToday ? "Today's schedule" : `Schedule · ${date}`}
          actions={
            <label className="dash-check">
              <input type="checkbox" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} /> Show cancelled
            </label>
          }
        >
          {schedule.data ? (
            <p className="dash-summary" aria-label="Schedule summary">
              <span>
                <strong>{schedule.data.summary.total}</strong> rounds
              </span>
              <span>{schedule.data.summary.scheduled} scheduled</span>
              <span>{schedule.data.summary.completed} completed</span>
              <span>{schedule.data.summary.no_show} no-show</span>
              <span>{schedule.data.summary.cancelled} cancelled</span>
            </p>
          ) : null}
          <AsyncBlock
            state={schedule}
            errorTitle="Couldn't load the schedule"
            lines={6}
            isEmpty={(d) => d.rounds.length === 0}
            empty={
              <EmptyState
                icon="📅"
                title={isToday ? 'No interviews scheduled today' : 'No interviews scheduled on this day'}
                action={bookLink ? <LinkButton to={bookLink} variant="primary">Book a round</LinkButton> : undefined}
              />
            }
          >
            {(d) => <Table columns={scheduleColumns} rows={d.rounds} rowKey={(r) => r.round_id} caption="Schedule" />}
          </AsyncBlock>
        </Card>

        <Card title="Gate rejections (7 days)" actions={<LinkButton to="/hr/gate-rejections" size="sm">View all →</LinkButton>}>
          <AsyncBlock
            state={rejections}
            errorTitle="Couldn't load gate rejections"
            isEmpty={(d) => d.items.length === 0}
            empty={<EmptyState icon="✓" title="No gate rejections in the last 7 days" />}
          >
            {(d) => <GateRejectionsTable items={d.items} onView={setViewing} compact />}
          </AsyncBlock>
        </Card>
      </div>
      <RejectionFilesModal rejection={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}
