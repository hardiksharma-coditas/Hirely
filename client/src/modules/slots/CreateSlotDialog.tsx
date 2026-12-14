// "Create slot" dialog with the "Repeat for multiple slots" helper (spec 02 §5.1). Single → POST /slots, repeat → POST /slots/batch.
import { useMemo, useState, type FormEvent } from 'react';
import { ApiClientError, errorMessage } from '../../core/api';
import { formatTime } from '../../../../shared/time';
import { slotApi, type BatchItemError, type Conflict, type Interviewer } from './slotApi';
import { addDays, hhmmToMinutes, localToIso, minutesToHhmm, splitRange } from './slotTime';

const DURATIONS = [30, 45, 60, 90];

/** Campus date + start/end 'HH:mm' → ISO pair; an end of 00:00 means midnight at the end of the day. */
export function rangeToIso(date: string, start: string, end: string, tz: string): { start: string; end: string } | null {
  const s = localToIso(date, start, tz);
  const e = end === '00:00' ? localToIso(addDays(date, 1), '00:00', tz) : localToIso(date, end, tz);
  return s && e ? { start: s, end: e } : null;
}

export interface CreateDefaults {
  date: string;
  start: string;
  interviewerId?: string;
}

interface Props {
  tz: string;
  isHr: boolean;
  interviewers: Interviewer[];
  defaults: CreateDefaults;
  onClose: () => void;
  onCreated: (count: number) => void;
}

export function CreateSlotDialog({ tz, isHr, interviewers, defaults, onClose, onCreated }: Props) {
  const active = interviewers.filter((i) => i.active);
  const [interviewerId, setInterviewerId] = useState(defaults.interviewerId ?? (isHr ? (active[0]?.id ?? '') : ''));
  const [date, setDate] = useState(defaults.date);
  const [start, setStart] = useState(defaults.start);
  const [duration, setDuration] = useState<number | 'custom'>(60);
  const [end, setEnd] = useState(minutesToHhmm(Math.min(hhmmToMinutes(defaults.start) + 60, 24 * 60 - 5)));
  const [notes, setNotes] = useState('');
  const [repeat, setRepeat] = useState(false);
  const [rangeEnd, setRangeEnd] = useState(minutesToHhmm(Math.min(hhmmToMinutes(defaults.start) + 180, 23 * 60 + 45)));
  const [length, setLength] = useState(60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);
  const [itemErrors, setItemErrors] = useState<BatchItemError[]>([]);

  const effectiveEnd = duration === 'custom' ? end : minutesToHhmm((hhmmToMinutes(start) + duration) % (24 * 60));
  const preview = useMemo(() => (repeat ? splitRange(start, rangeEnd, length) : []), [repeat, start, rangeEnd, length]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setConflicts([]);
    setItemErrors([]);
    if (isHr && !interviewerId) return setError('Choose an interviewer.');
    const who = isHr ? { interviewerId } : {};
    setBusy(true);
    try {
      if (repeat) {
        if (!preview.length) throw new Error('The range does not fit a single slot.');
        const slots = preview.map((p) => {
          const r = rangeToIso(date, p.start, p.end, tz);
          if (!r) throw new Error(`${p.start} is not a valid time on ${date}.`);
          return { ...r, notes: notes || null };
        });
        const res = await slotApi.batch({ ...who, slots });
        onCreated(res.items.length);
      } else {
        const r = rangeToIso(date, start, effectiveEnd, tz);
        if (!r) throw new Error('That time does not exist on this date (campus time).');
        await slotApi.create({ ...who, ...r, notes: notes || null });
        onCreated(1);
      }
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiClientError) {
        const d = err.details as { conflicts?: Conflict[]; errors?: BatchItemError[]; fields?: Array<{ message: string }> } | null;
        if (d?.conflicts) setConflicts(d.conflicts);
        if (d?.errors) setItemErrors(d.errors);
        if (d?.fields?.length && !d.errors) setError(d.fields.map((f) => f.message).join(' '));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="slots-modal-backdrop" role="presentation" onClick={onClose}>
      <form className="slots-modal" role="dialog" aria-label="Create slot" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h2>Create slot</h2>
        {isHr && (
          <label>
            Interviewer
            <select value={interviewerId} onChange={(e) => setInterviewerId(e.target.value)} required>
              <option value="">Select…</option>
              {active.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Date
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
        </label>
        <div className="slots-row">
          <label>
            Start
            <input type="time" step={900} value={start} onChange={(e) => setStart(e.target.value)} required />
          </label>
          {!repeat && (
            <label>
              Duration
              <select value={String(duration)} onChange={(e) => setDuration(e.target.value === 'custom' ? 'custom' : Number(e.target.value))}>
                {DURATIONS.map((d) => (
                  <option key={d} value={d}>
                    {d} min
                  </option>
                ))}
                <option value="custom">Custom end…</option>
              </select>
            </label>
          )}
          {!repeat && duration === 'custom' && (
            <label>
              End
              <input type="time" step={900} value={end} onChange={(e) => setEnd(e.target.value)} required />
            </label>
          )}
        </div>
        <label className="slots-check">
          <input type="checkbox" checked={repeat} onChange={(e) => setRepeat(e.target.checked)} /> Repeat for multiple slots
        </label>
        {repeat && (
          <div className="slots-repeat">
            <div className="slots-row">
              <label>
                Until
                <input type="time" step={900} value={rangeEnd} onChange={(e) => setRangeEnd(e.target.value)} required />
              </label>
              <label>
                Slot length
                <select value={length} onChange={(e) => setLength(Number(e.target.value))}>
                  {DURATIONS.map((d) => (
                    <option key={d} value={d}>
                      {d} min
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="slots-preview" aria-label="Preview">
              {preview.length === 0 ? (
                <em>No slots fit this range.</em>
              ) : (
                <ol>
                  {preview.map((p, i) => {
                    const ie = itemErrors.find((x) => x.index === i);
                    return (
                      <li key={p.start} className={ie ? 'has-error' : undefined}>
                        {p.start}–{p.end}
                        {ie && <span className="slots-item-error"> — {ie.message}</span>}
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </div>
        )}
        <label>
          Notes
          <input type="text" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Room 2" />
        </label>
        <p className="slots-hint">Times are campus time ({tz}).</p>
        {error && (
          <div className="slots-error" role="alert">
            {error}
            {conflicts.length > 0 && (
              <ul>
                {conflicts.map((c) => (
                  <li key={c.id}>
                    Conflicts with {formatTime(c.start, tz)}–{formatTime(c.end, tz)} ({c.status.toLowerCase()})
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="slots-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Saving…' : repeat ? `Create ${preview.length} slots` : 'Create slot'}
          </button>
        </div>
      </form>
    </div>
  );
}
