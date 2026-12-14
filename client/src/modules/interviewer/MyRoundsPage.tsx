// "My rounds" — INTERVIEWER landing page (spec 04 §5.1, T4.1).
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import { campusDate, formatDate, formatDateTime, formatTime } from '../../../../shared/time';
import { gateChip, interviewerApi, type OutcomeResponse, type RoundDto, type RoundList, type RoundScope } from './api';
import { OutcomeDialog, type OutcomeMode } from './OutcomeDialog';
import './interviewer.css';

const TABS: Array<{ scope: RoundScope; label: string; empty: string }> = [
  { scope: 'needs_outcome', label: 'Needs outcome', empty: 'Nothing waiting for an outcome' },
  { scope: 'upcoming', label: 'Upcoming', empty: 'No upcoming rounds' },
  { scope: 'past', label: 'Past (30 days)', empty: 'No past rounds in the last 30 days' },
];

export function GateChip({ state }: { state: RoundDto['candidate']['derivedState'] }) {
  const c = gateChip(state);
  return <span className={`iv-chip iv-chip-${c.tone}`}>{c.label}</span>;
}

export function MyRoundsPage() {
  const { timezone } = useAuth();
  const [scope, setScope] = useState<RoundScope | null>(null);
  const [data, setData] = useState<RoundList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ mode: OutcomeMode; round: RoundDto } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const load = useCallback(
    async (s: RoundScope | null) => {
      try {
        let effective = s;
        if (effective === null) {
          // First load: "Needs outcome" first when not empty, else "Upcoming".
          const needs = await interviewerApi.listRounds('needs_outcome');
          effective = needs.items.length > 0 ? 'needs_outcome' : 'upcoming';
          setScope(effective);
          if (effective === 'needs_outcome') {
            setData(needs);
            setError(null);
            return;
          }
        }
        const res = await interviewerApi.listRounds(effective);
        setData(res);
        setError(null);
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [],
  );

  useEffect(() => {
    void load(scope);
    const onFocus = () => void load(scope);
    window.addEventListener('focus', onFocus);
    const t = window.setInterval(() => void load(scope), 60_000);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(t);
    };
  }, [scope, load]);

  function onDone(res: OutcomeResponse) {
    setDialog(null);
    const n = res.autoCancelledRoundIds.length;
    setFlash(
      res.notice ??
        (n > 0
          ? `Saved. ${n} remaining round(s) were cancelled.`
          : res.candidate.interviewCompletedAt
            ? `Saved. ${res.candidate.name}'s interview is complete.`
            : 'Saved.'),
    );
    void load(scope);
  }

  const today = campusDate(new Date(), timezone);
  const groups: Array<{ day: string; label: string; items: RoundDto[] }> = [];
  for (const r of data?.items ?? []) {
    const day = campusDate(r.slot.start, timezone);
    let g = groups.find((x) => x.day === day);
    if (!g) {
      g = { day, label: day === today ? 'Today' : formatDate(r.slot.start, timezone), items: [] };
      groups.push(g);
    }
    g.items.push(r);
  }
  const tab = TABS.find((t) => t.scope === scope);

  return (
    <div className="iv-page">
      <h1>My rounds</h1>
      <div className="iv-tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.scope} role="tab" aria-selected={scope === t.scope} className={scope === t.scope ? 'active' : ''} onClick={() => setScope(t.scope)}>
            {t.label}
            {t.scope !== 'past' && data && data.counts[t.scope] > 0 && <span className="iv-badge">{data.counts[t.scope]}</span>}
          </button>
        ))}
      </div>
      {flash && (
        <div className="iv-note iv-note-info" role="status">
          {flash} <button className="iv-link" onClick={() => setFlash(null)}>Dismiss</button>
        </div>
      )}
      {error && <div className="iv-note iv-note-bad">{error}</div>}
      {!data && !error && <div className="iv-muted">Loading…</div>}
      {data && data.items.length === 0 && <div className="iv-empty">{tab?.empty}</div>}
      {groups.map((g) => (
        <section key={g.day} className="iv-day">
          {scope === 'upcoming' && <h2 className="iv-day-label">{g.label}</h2>}
          <ul className="iv-list">
            {g.items.map((r) => (
              <RoundRow key={r.roundId} round={r} timezone={timezone} showDate={scope !== 'upcoming'} onAction={(mode) => setDialog({ mode, round: r })} />
            ))}
          </ul>
        </section>
      ))}
      {dialog && (
        <OutcomeDialog
          mode={dialog.mode}
          round={dialog.round}
          remainingScheduled={dialog.round.otherScheduledRounds}
          onClose={() => setDialog(null)}
          onDone={onDone}
          onStale={() => void load(scope)}
        />
      )}
    </div>
  );
}

function RoundRow({ round: r, timezone, showDate, onAction }: { round: RoundDto; timezone: string; showDate: boolean; onAction: (m: OutcomeMode) => void }) {
  const notStarted = r.status === 'SCHEDULED' && !r.canRecordOutcome;
  const tip = notStarted ? `Available from ${formatDateTime(r.slot.start, timezone)}` : undefined;
  return (
    <li className="iv-row">
      <div className="iv-row-time">
        {showDate ? formatDateTime(r.slot.start, timezone) : `${formatTime(r.slot.start, timezone)}–${formatTime(r.slot.end, timezone)}`}
        <div className="iv-muted">
          Round {r.roundNumber} of {r.totalRounds}
        </div>
      </div>
      <div className="iv-row-main">
        <Link to={`/interviewer/candidates/${r.candidate.id}`} className="iv-cand">
          {r.candidate.name}
        </Link>
        <div className="iv-muted">{r.candidate.position}</div>
      </div>
      <div className="iv-row-state">
        <GateChip state={r.candidate.derivedState} />
        {r.status !== 'SCHEDULED' && (
          <span className={`iv-chip iv-chip-status`}>
            {r.status === 'COMPLETED' ? `Completed · ${r.result ?? '—'}` : r.status === 'NO_SHOW' ? 'No-show' : 'Cancelled'}
          </span>
        )}
      </div>
      <div className="iv-row-actions">
        {r.status === 'SCHEDULED' && (
          <>
            <button className="iv-btn-primary" disabled={!r.canRecordOutcome} title={tip} onClick={() => onAction('complete')}>
              Complete
            </button>
            <button disabled={!r.canRecordOutcome} title={tip} onClick={() => onAction('no_show')}>
              No-show
            </button>
          </>
        )}
        {r.canCorrect && (
          <button className="iv-link" title={r.correctableUntil ? `Editable until ${formatDateTime(r.correctableUntil, timezone)}` : undefined} onClick={() => onAction('correct')}>
            Edit outcome
          </button>
        )}
      </div>
    </li>
  );
}
