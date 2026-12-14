// Slot picker modal for booking and rescheduling (spec 03 §5.4).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { campusDate, zonedTimeToUtc } from '../../../../shared/time';
import { ApiClientError } from '../../core/api';
import { useAuth } from '../../core/auth';
import { candidatesApi, type BookableSlot, type RoundView } from './api';
import { ErrorBox, formatDateTime, formatTime, Modal } from './ui';

function newKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function SlotPicker({
  candidateId,
  mode,
  round,
  nextRoundNumber,
  preselectSlotId,
  onClose,
  onDone,
}: {
  candidateId: string;
  mode: 'book' | 'reschedule';
  round?: RoundView;
  nextRoundNumber: number;
  preselectSlotId?: string | null;
  onClose: () => void;
  onDone: (r: RoundView) => void;
}) {
  const { timezone } = useAuth();
  const today = campusDate(new Date(), timezone);
  const [fromDay, setFromDay] = useState(today);
  const [toDay, setToDay] = useState(() => campusDate(new Date(Date.now() + 14 * 86_400_000), timezone));
  const [interviewerId, setInterviewerId] = useState('');
  const [slots, setSlots] = useState<BookableSlot[] | null>(null);
  const [selected, setSelected] = useState<BookableSlot | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [idemKey, setIdemKey] = useState(newKey);

  const load = useCallback(async () => {
    try {
      const from = zonedTimeToUtc(fromDay, timezone).toISOString();
      const end = new Date(zonedTimeToUtc(toDay, timezone).getTime() + 86_400_000).toISOString();
      const list = await candidatesApi.bookable({ from, to: end, candidateId, roundId: round?.id });
      setSlots(list);
      setError(null);
      if (preselectSlotId) {
        const pre = list.find((s) => s.slotId === preselectSlotId);
        if (pre) setSelected(pre);
      }
    } catch (e) {
      setError(e);
    }
  }, [fromDay, toDay, timezone, candidateId, round?.id, preselectSlotId]);

  useEffect(() => {
    void load();
  }, [load]);

  const interviewers = useMemo(() => {
    const m = new Map<string, string>();
    slots?.forEach((s) => m.set(s.interviewer.id, s.interviewer.name));
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [slots]);

  const byDay = useMemo(() => {
    const groups = new Map<string, BookableSlot[]>();
    for (const s of slots ?? []) {
      if (interviewerId && s.interviewer.id !== interviewerId) continue;
      if (round && s.slotId === round.slot.id) continue;
      const d = campusDate(s.start, timezone);
      groups.set(d, [...(groups.get(d) ?? []), s]);
    }
    return [...groups.entries()];
  }, [slots, interviewerId, round, timezone]);

  async function confirm() {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const r =
        mode === 'book'
          ? await candidatesApi.book(candidateId, selected.slotId, idemKey)
          : await candidatesApi.reschedule(round!.id, selected.slotId, reason.trim() || undefined);
      onDone(r);
    } catch (e) {
      if (e instanceof ApiClientError && (e.code === 'SLOT_NOT_AVAILABLE' || e.code === 'SLOT_IN_PAST' || e.code === 'INTERVIEWER_INACTIVE')) {
        setNotice('This slot was just taken — pick another.');
        setSelected(null);
        setIdemKey(newKey());
        void load();
      } else setError(e);
    } finally {
      setBusy(false);
    }
  }

  const n = mode === 'book' ? nextRoundNumber : round!.roundNumber;

  return (
    <Modal title={mode === 'book' ? `Book round ${n}` : `Reschedule round ${n}`} onClose={onClose}>
      {mode === 'reschedule' && round ? (
        <div className="m3-info">
          Current slot: {formatDateTime(round.slot.start, timezone)} with {round.interviewer.name}
        </div>
      ) : null}
      {!selected ? (
        <>
          <div className="m3-row">
            <label className="m3-field">
              <span>From</span>
              <input type="date" value={fromDay} min={today} onChange={(e) => setFromDay(e.target.value || today)} />
            </label>
            <label className="m3-field">
              <span>To</span>
              <input type="date" value={toDay} min={fromDay} onChange={(e) => setToDay(e.target.value || fromDay)} />
            </label>
            <label className="m3-field">
              <span>Interviewer</span>
              <select value={interviewerId} onChange={(e) => setInterviewerId(e.target.value)}>
                <option value="">Any</option>
                {interviewers.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {notice ? (
            <div className="m3-warn" role="status">
              {notice}
            </div>
          ) : null}
          <ErrorBox error={error} />
          <div className="m3-slots">
            {slots === null ? <div className="m3-muted">Loading slots…</div> : null}
            {slots && byDay.length === 0 ? <div className="m3-empty">No bookable slots in this range.</div> : null}
            {byDay.map(([day, list]) => (
              <div key={day} className="m3-slot-day">
                <h3>{formatDateTime(list[0].start, timezone).split(',')[0]}</h3>
                <div className="m3-slot-grid">
                  {list.map((s) => (
                    <button type="button" key={s.slotId} className="m3-slot" onClick={() => (setSelected(s), setNotice(null))}>
                      <strong>
                        {formatTime(s.start, timezone)}–{formatTime(s.end, timezone)}
                      </strong>
                      <span>{s.interviewer.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </>
      ) : (
        <div className="m3-confirm">
          <p>
            Round {n} with <strong>{selected.interviewer.name}</strong> on <strong>{formatDateTime(selected.start, timezone)}</strong>. The candidate and
            the interviewer will be emailed.
          </p>
          {mode === 'reschedule' ? (
            <>
              <p className="m3-muted">Old slot will be freed.</p>
              <label className="m3-field">
                <span>Reason (optional)</span>
                <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
              </label>
            </>
          ) : null}
          <ErrorBox error={error} />
          <div className="m3-actions">
            <button type="button" className="m3-btn" onClick={() => setSelected(null)} disabled={busy}>
              Back
            </button>
            <button type="button" className="m3-btn m3-btn--primary" onClick={confirm} disabled={busy}>
              {busy ? 'Saving…' : mode === 'book' ? 'Confirm booking' : 'Confirm reschedule'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
