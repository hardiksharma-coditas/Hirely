// Complete / No-show / Correct dialog (spec 04 §5.3–5.5). Result is mandatory (OQ-5).
import { useState, type FormEvent } from 'react';
import { ApiClientError, errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import type { RoundResult } from '../../../../shared/enums';
import { formatDateTime } from '../../../../shared/time';
import { interviewerApi, type OutcomeResponse, type RoundDto } from './api';

export type OutcomeMode = 'complete' | 'no_show' | 'correct';

export interface OutcomeDialogProps {
  mode: OutcomeMode;
  round: RoundDto;
  /** Other SCHEDULED rounds of the candidate (for the FAIL warning). */
  remainingScheduled: number;
  onClose: () => void;
  onDone: (res: OutcomeResponse) => void;
  /** Called on 403/409 so the parent reloads its data. */
  onStale?: () => void;
}

const RESULTS: RoundResult[] = ['PASS', 'FAIL', 'HOLD'];

export function OutcomeDialog({ mode, round, remainingScheduled, onClose, onDone, onStale }: OutcomeDialogProps) {
  const { timezone } = useAuth();
  const [status, setStatus] = useState<'COMPLETED' | 'NO_SHOW'>(mode === 'no_show' || (mode === 'correct' && round.status === 'NO_SHOW') ? 'NO_SHOW' : 'COMPLETED');
  const [result, setResult] = useState<RoundResult | null>(mode === 'correct' ? round.result : null);
  const [feedback, setFeedback] = useState(mode === 'correct' ? (round.feedback ?? '') : '');
  const [note, setNote] = useState(mode === 'correct' ? (round.noShowNote ?? '') : '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isCompleted = status === 'COMPLETED';
  const failWarning = isCompleted && result === 'FAIL' && remainingScheduled > 0 && !(mode === 'correct' && round.result === 'FAIL');
  const wasFail = mode === 'correct' && round.status === 'COMPLETED' && round.result === 'FAIL' && !(isCompleted && result === 'FAIL');
  const state = round.candidate.derivedState;
  const canSubmit = !busy && (!isCompleted || result !== null) && (mode !== 'correct' || reason.trim().length >= 5);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      let res: OutcomeResponse;
      const fb = feedback.trim() || null;
      const nt = note.trim() || null;
      if (mode === 'complete') res = await interviewerApi.complete(round.roundId, { result: result!, feedback: fb, version: round.version });
      else if (mode === 'no_show') res = await interviewerApi.noShow(round.roundId, { note: nt, version: round.version });
      else
        res = await interviewerApi.correct(round.roundId, {
          status,
          result: isCompleted ? result : null,
          feedback: isCompleted ? fb : null,
          note: isCompleted ? null : nt,
          correctionReason: reason.trim(),
          version: round.version,
        });
      onDone(res);
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiClientError && (err.status === 403 || err.status === 409)) onStale?.();
    } finally {
      setBusy(false);
    }
  }

  const title = mode === 'complete' ? 'Complete round' : mode === 'no_show' ? 'Mark no-show' : 'Edit outcome';
  const confirmLabel = failWarning ? 'Fail and end interviews' : mode === 'no_show' ? 'Mark no-show' : mode === 'correct' ? 'Save correction' : 'Complete round';

  return (
    <div className="iv-modal-backdrop" role="presentation" onClick={onClose}>
      <form className="iv-modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>{title}</h2>
        <p className="iv-muted">
          {round.candidate.name} · Round {round.roundNumber} of {round.totalRounds} · {formatDateTime(round.slot.start, timezone)}
        </p>

        {mode === 'correct' && (
          <fieldset className="iv-field">
            <legend>Status</legend>
            <label>
              <input type="radio" name="status" checked={status === 'COMPLETED'} onChange={() => setStatus('COMPLETED')} /> Completed
            </label>
            <label>
              <input type="radio" name="status" checked={status === 'NO_SHOW'} onChange={() => { setStatus('NO_SHOW'); setResult(null); }} /> No-show
            </label>
            {round.correctableUntil && <div className="iv-muted">Editable until {formatDateTime(round.correctableUntil, timezone)}</div>}
          </fieldset>
        )}

        {isCompleted ? (
          <>
            <fieldset className="iv-field">
              <legend>Result (required)</legend>
              {RESULTS.map((r) => (
                <label key={r}>
                  <input type="radio" name="result" value={r} checked={result === r} onChange={() => setResult(r)} /> {r}
                </label>
              ))}
            </fieldset>
            <label className="iv-field">
              <span>Feedback</span>
              <textarea value={feedback} maxLength={5000} rows={5} onChange={(e) => setFeedback(e.target.value)} />
              <span className="iv-muted iv-counter">{feedback.length} / 5000</span>
            </label>
            {mode === 'complete' && state !== 'CHECKED_IN' && state !== 'INTERVIEW_COMPLETE' && (
              <div className="iv-note iv-note-info">Candidate has not checked in at the gate.</div>
            )}
          </>
        ) : (
          <>
            <label className="iv-field">
              <span>Note (optional)</span>
              <textarea value={note} maxLength={1000} rows={3} onChange={(e) => setNote(e.target.value)} />
            </label>
            {state === 'CHECKED_IN' && (
              <div className="iv-note iv-note-warn">The gate shows this candidate on campus. Confirm they did not attend this round.</div>
            )}
          </>
        )}

        {failWarning && (
          <div className="iv-note iv-note-bad" role="alert">
            This ends the candidate's interviews. {remainingScheduled} remaining round(s) will be cancelled and their slots freed.
          </div>
        )}
        {wasFail && <div className="iv-note iv-note-warn">Cancelled rounds are not restored; ask HR to rebook.</div>}

        {mode === 'correct' && (
          <label className="iv-field">
            <span>Reason for change (required)</span>
            <textarea value={reason} minLength={5} maxLength={500} rows={2} onChange={(e) => setReason(e.target.value)} />
          </label>
        )}

        {error && <div className="iv-note iv-note-bad">{error}</div>}

        <div className="iv-actions">
          <button type="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className={failWarning ? 'iv-btn-danger' : 'iv-btn-primary'} disabled={!canSubmit}>
            {busy ? 'Saving…' : confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
