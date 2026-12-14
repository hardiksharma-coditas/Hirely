// Slot detail panel (spec 02 §5.1 table): edit / cancel FREE future slots, notes-only on BOOKED,
// HR cascade-cancel, read-only history for CANCELLED / EXPIRED / PAST.
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { ApiClientError, errorMessage } from '../../core/api';
import { formatDate, formatDateTime, formatTime } from '../../../../shared/time';
import { slotApi, type Conflict, type Slot } from './slotApi';
import { campusDate, localTime } from './slotTime';
import { rangeToIso } from './CreateSlotDialog';

interface Props {
  slot: Slot;
  tz: string;
  isHr: boolean;
  nameOf: (userId: string | null) => string;
  onClose: () => void;
  onChanged: (slot: Slot | null) => void;
}

export function SlotPanel({ slot: initial, tz, isHr, nameOf, onClose, onChanged }: Props) {
  const [slot, setSlot] = useState(initial);
  const [date, setDate] = useState(campusDate(initial.start, tz));
  const [start, setStart] = useState(localTime(initial.start, tz));
  const [end, setEnd] = useState(localTime(initial.end, tz));
  const [notes, setNotes] = useState(initial.notes ?? '');
  const [reason, setReason] = useState('');
  const [mode, setMode] = useState<'view' | 'cancel'>('view');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [info, setInfo] = useState<string | null>(null);

  const future = new Date(slot.start).getTime() > Date.now();
  const editable = future && slot.status !== 'CANCELLED';
  const isFree = slot.status === 'FREE';
  const isBooked = slot.status === 'BOOKED';

  async function handleError(err: unknown) {
    setError(errorMessage(err));
    if (err instanceof ApiClientError) {
      const d = err.details as { conflicts?: Conflict[] } | null;
      if (d?.conflicts) setConflicts(d.conflicts);
      if (err.code === 'VERSION_CONFLICT') {
        // Reload the slot but keep the user's edits so they can retry.
        try {
          const fresh = await slotApi.get(slot.id);
          setSlot(fresh);
          onChanged(fresh);
          setError('This slot changed since you opened it. It has been reloaded; your edits are kept, review and retry.');
        } catch {
          /* keep original error */
        }
      }
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setConflicts([]);
    setInfo(null);
    setBusy(true);
    try {
      const body: { version: number; start?: string; end?: string; notes: string | null } = { version: slot.version, notes: notes.trim() || null };
      if (isFree) {
        const r = rangeToIso(date, start, end, tz);
        if (!r) throw new Error('That time does not exist on this date (campus time).');
        body.start = r.start;
        body.end = r.end;
      }
      const updated = await slotApi.update(slot.id, body);
      setSlot(updated);
      onChanged(updated);
      setInfo('Saved.');
    } catch (err) {
      await handleError(err);
    } finally {
      setBusy(false);
    }
  }

  async function cancel(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!reason.trim()) return setError('A reason is required.');
    setBusy(true);
    try {
      const updated = await slotApi.cancel(slot.id, { version: slot.version, reason: reason.trim(), cascade: isBooked ? true : undefined });
      setSlot(updated);
      onChanged(updated);
      setMode('view');
    } catch (err) {
      await handleError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="slots-panel" aria-label="Slot details">
      <header>
        <h2>Slot</h2>
        <button type="button" className="link" onClick={onClose} aria-label="Close panel">
          ✕
        </button>
      </header>
      <p className="slots-panel-when">
        <strong>{formatDate(slot.start, tz)}</strong>
        <br />
        {formatTime(slot.start, tz)}–{formatTime(slot.end, tz)} ({tz})
      </p>
      <p>
        <span className={`slots-badge st-${slot.displayState.toLowerCase()}`}>{slot.displayState}</span>
        {isHr && <span className="slots-panel-iv"> · {slot.interviewer.name}{slot.interviewer.active ? '' : ' (inactive)'}</span>}
      </p>
      {slot.booking && (
        <p className="slots-booking">
          {slot.booking.candidateName} · Round {slot.booking.roundNumber}
          {isHr && (
            <>
              {' '}
              · <Link to={`/candidates/${slot.booking.candidateId}`}>Open round</Link>
            </>
          )}
        </p>
      )}

      {editable && mode === 'view' && (
        <form onSubmit={save} className="slots-panel-form">
          {isFree ? (
            <>
              <label>
                Date
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
              </label>
              <div className="slots-row">
                <label>
                  Start
                  <input type="time" step={900} value={start} onChange={(e) => setStart(e.target.value)} required />
                </label>
                <label>
                  End
                  <input type="time" step={900} value={end} onChange={(e) => setEnd(e.target.value)} required />
                </label>
              </div>
            </>
          ) : (
            <p className="slots-hint">The time of a booked slot is read-only.</p>
          )}
          <label>
            Notes
            <input type="text" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
          <div className="slots-actions">
            <button type="submit" className="primary" disabled={busy}>
              Save
            </button>
            {(isFree || isHr) && (
              <button type="button" className="danger" onClick={() => setMode('cancel')}>
                {isBooked ? 'Cancel slot and round' : 'Cancel slot'}
              </button>
            )}
          </div>
          {isBooked && !isHr && <p className="slots-notice">This slot is booked. Contact HR to reschedule or cancel.</p>}
          {isBooked && isHr && slot.booking && (
            <p>
              <Link to={`/candidates/${slot.booking.candidateId}`}>Reschedule round</Link>
            </p>
          )}
          {isFree && isHr && (
            <p>
              <Link to={`/candidates?bookSlot=${encodeURIComponent(slot.id)}`}>Book candidate</Link>
            </p>
          )}
        </form>
      )}

      {editable && mode === 'cancel' && (
        <form onSubmit={cancel} className="slots-panel-form">
          {isBooked && (
            <p className="slots-warning">
              This also cancels {slot.booking ? `${slot.booking.candidateName}'s round ${slot.booking.roundNumber}` : 'the booked round'}. The
              candidate and interviewer will be emailed.
            </p>
          )}
          <label>
            Reason (required)
            <textarea maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} required />
          </label>
          <div className="slots-actions">
            <button type="button" onClick={() => setMode('view')}>
              Back
            </button>
            <button type="submit" className="danger" disabled={busy}>
              Confirm cancel
            </button>
          </div>
        </form>
      )}

      {!editable && (
        <dl className="slots-audit">
          <dt>Created by</dt>
          <dd>
            {nameOf(slot.createdBy)} · {formatDateTime(slot.createdAt, tz)}
          </dd>
          {slot.cancelledAt && (
            <>
              <dt>Cancelled by</dt>
              <dd>
                {nameOf(slot.cancelledBy)} · {formatDateTime(slot.cancelledAt, tz)}
              </dd>
              <dt>Reason</dt>
              <dd>{slot.cancelReason}</dd>
            </>
          )}
          {slot.notes && (
            <>
              <dt>Notes</dt>
              <dd>{slot.notes}</dd>
            </>
          )}
        </dl>
      )}

      {info && <p className="slots-info">{info}</p>}
      {error && (
        <div className="slots-error" role="alert">
          {error}
          {conflicts.length > 0 && (
            <ul>
              {conflicts.map((c) => (
                <li key={c.id}>
                  Conflicts with {formatTime(c.start, tz)}–{formatTime(c.end, tz)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </aside>
  );
}
