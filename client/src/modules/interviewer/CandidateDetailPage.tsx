// Read-only candidate detail for interviewers (spec 04 §5.2, T4.2). D9: registered photo only,
// no contact details, no ID document.
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import { formatDateTime, formatTime } from '../../../../shared/time';
import { interviewerApi, type CandidateDetail, type OutcomeResponse, type RoundDto } from './api';
import { GateChip } from './MyRoundsPage';
import { OutcomeDialog, type OutcomeMode } from './OutcomeDialog';
import './interviewer.css';

export function CandidateDetailPage() {
  const { id = '' } = useParams();
  const { timezone } = useAuth();
  const [data, setData] = useState<CandidateDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [photoFailed, setPhotoFailed] = useState(false);
  const [dialog, setDialog] = useState<{ mode: OutcomeMode; round: RoundDto } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await interviewerApi.candidate(id));
      setPhotoFailed(false);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  function onDone(res: OutcomeResponse) {
    setDialog(null);
    const n = res.autoCancelledRoundIds.length;
    setFlash(res.notice ?? (n > 0 ? `Saved. ${n} remaining round(s) were cancelled.` : 'Saved.'));
    void load();
  }

  if (error && !data) {
    return (
      <div className="iv-page">
        <Link to="/interviewer">← My rounds</Link>
        <div className="iv-note iv-note-bad">{error}</div>
      </div>
    );
  }
  if (!data) return <div className="iv-page iv-muted">Loading…</div>;

  const showPhoto = data.photoUrl && !photoFailed;
  return (
    <div className="iv-page">
      <Link to="/interviewer">← My rounds</Link>
      <div className="iv-cand-header">
        <div className="iv-photo">
          {showPhoto ? (
            // Signed link expires after a few minutes; on error we reload to get a fresh one.
            <img src={data.photoUrl!} alt={`Registered photo of ${data.name}`} onError={() => setPhotoFailed(true)} />
          ) : (
            <div className="iv-photo-placeholder">
              {data.photoRemoved ? 'Photo removed under the retention policy' : (
                <button className="iv-link" onClick={() => void load()}>Reload photo</button>
              )}
            </div>
          )}
        </div>
        <div>
          <h1>{data.name}</h1>
          <div className="iv-muted">{data.position}</div>
          <GateChip state={data.derivedState} />
        </div>
      </div>

      {data.interviewCompletedAt && (
        <div className="iv-note iv-note-info">
          Interview complete at {formatTime(data.interviewCompletedAt, timezone)} (
          {data.completionReason === 'REJECTED_MIDWAY'
            ? `rejected in round ${data.rounds.find((r) => r.status === 'COMPLETED' && r.result === 'FAIL')?.roundNumber ?? '?'}`
            : 'all rounds done'}
          )
        </div>
      )}
      {flash && <div className="iv-note iv-note-info" role="status">{flash}</div>}
      {error && <div className="iv-note iv-note-bad">{error}</div>}

      <h2>Rounds</h2>
      <ol className="iv-timeline">
        {data.rounds.map((r) => (
          <li key={r.roundId} className={`iv-tl-item ${r.isMine ? 'mine' : ''} ${r.status === 'CANCELLED' ? 'cancelled' : ''}`}>
            <div className="iv-tl-head">
              <strong>Round {r.roundNumber}</strong> · {r.isMine ? 'You' : r.interviewerName} · {formatDateTime(r.start, timezone)}
            </div>
            <div>
              {r.status === 'COMPLETED' ? `Completed · ${r.result ?? 'no result'}` : r.status === 'NO_SHOW' ? 'No-show' : r.status === 'CANCELLED' ? `Cancelled${r.cancelReasonCode === 'AUTO_AFTER_FAIL' ? ' (after FAIL)' : ''}` : 'Scheduled'}
            </div>
            {r.isMine && r.feedback && <p className="iv-feedback">{r.feedback}</p>}
            {r.isMine && r.noShowNote && <p className="iv-feedback">{r.noShowNote}</p>}
            {r.isMine && (
              <div className="iv-row-actions">
                {r.status === 'SCHEDULED' && (
                  <>
                    <button
                      className="iv-btn-primary"
                      disabled={!r.canRecordOutcome}
                      title={r.canRecordOutcome ? undefined : `Available from ${formatDateTime(r.start, timezone)}`}
                      onClick={() => setDialog({ mode: 'complete', round: r })}
                    >
                      Complete
                    </button>
                    <button
                      disabled={!r.canRecordOutcome}
                      title={r.canRecordOutcome ? undefined : `Available from ${formatDateTime(r.start, timezone)}`}
                      onClick={() => setDialog({ mode: 'no_show', round: r })}
                    >
                      No-show
                    </button>
                  </>
                )}
                {r.canCorrect && (
                  <button className="iv-link" onClick={() => setDialog({ mode: 'correct', round: r })}>
                    Edit outcome
                  </button>
                )}
                {r.canCorrect && r.correctableUntil && <span className="iv-muted">Editable until {formatDateTime(r.correctableUntil, timezone)}</span>}
              </div>
            )}
          </li>
        ))}
      </ol>

      {dialog && (
        <OutcomeDialog
          mode={dialog.mode}
          round={dialog.round}
          remainingScheduled={dialog.round.otherScheduledRounds}
          onClose={() => setDialog(null)}
          onDone={onDone}
          onStale={() => void load()}
        />
      )}
    </div>
  );
}
