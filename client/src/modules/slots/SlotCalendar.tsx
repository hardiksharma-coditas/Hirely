// Week / day calendar of slots (spec 02 §5.1). Week: one column per day, coloured by interviewer when
// several are shown. Day: one column per selected interviewer (HR) or a single column.
import type { MouseEvent } from 'react';
import { formatTime } from '../../../../shared/time';
import type { Interviewer, Slot } from './slotApi';
import { addDays, campusDate, minutesOfDay, minutesToHhmm, snap } from './slotTime';

const HOUR_PX = 48;
const PALETTE = ['#2b6cb0', '#b7791f', '#6b46c1', '#2c7a7b', '#c53030', '#2f855a', '#975a16', '#553c9a'];

export function interviewerColour(index: number): string {
  return PALETTE[index % PALETTE.length];
}

export interface Column {
  key: string;
  label: string;
  date: string;
  interviewerId?: string;
}

interface Props {
  tz: string;
  mode: 'week' | 'day';
  anchor: string; // campus date
  slots: Slot[];
  interviewers: Interviewer[]; // columns for day view (HR multi-select); colour legend for week view
  colourBy: Map<string, string> | null;
  canCreate: boolean;
  onSlotClick: (slot: Slot) => void;
  onEmptyClick: (date: string, hhmm: string, interviewerId?: string) => void;
  weekStart: string;
}

export function SlotCalendar({ tz, mode, anchor, slots, interviewers, colourBy, canCreate, onSlotClick, onEmptyClick, weekStart }: Props) {
  const columns: Column[] =
    mode === 'week'
      ? Array.from({ length: 7 }, (_, i) => {
          const d = addDays(weekStart, i);
          return { key: d, label: dayLabel(d), date: d };
        })
      : interviewers.length > 1
        ? interviewers.map((iv) => ({ key: iv.id, label: iv.name, date: anchor, interviewerId: iv.id }))
        : [{ key: anchor, label: dayLabel(anchor), date: anchor, interviewerId: interviewers[0]?.id }];

  // Visible hours: 07–21 by default, widened to fit any slot.
  let minH = 7;
  let maxH = 21;
  for (const s of slots) {
    minH = Math.min(minH, Math.floor(minutesOfDay(s.start, tz) / 60));
    const endMin = campusDate(s.end, tz) !== campusDate(s.start, tz) ? 24 * 60 : minutesOfDay(s.end, tz);
    maxH = Math.max(maxH, Math.ceil(endMin / 60));
  }
  const hours = Array.from({ length: maxH - minH }, (_, i) => minH + i);
  const height = hours.length * HOUR_PX;
  const now = Date.now();

  function clickEmpty(e: MouseEvent<HTMLDivElement>, col: Column) {
    if (!canCreate || e.target !== e.currentTarget) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const min = snap(minH * 60 + ((e.clientY - rect.top) / HOUR_PX) * 60, 15);
    onEmptyClick(col.date, minutesToHhmm(Math.min(min, 23 * 60 + 45)), col.interviewerId);
  }

  return (
    <div className="slots-cal" role="grid" aria-label={mode === 'week' ? 'Week calendar' : 'Day calendar'}>
      <div className="slots-cal-head">
        <div className="slots-cal-gutter" />
        {columns.map((c) => (
          <div key={c.key} className="slots-cal-colhead" role="columnheader">
            {c.label}
          </div>
        ))}
      </div>
      <div className="slots-cal-body" style={{ height }}>
        <div className="slots-cal-gutter">
          {hours.map((h) => (
            <div key={h} className="slots-cal-hour" style={{ height: HOUR_PX }}>
              {String(h).padStart(2, '0')}:00
            </div>
          ))}
        </div>
        {columns.map((c) => {
          const colSlots = slots.filter((s) => campusDate(s.start, tz) === c.date && (!c.interviewerId || mode === 'week' || s.interviewer.id === c.interviewerId));
          return (
            <div
              key={c.key}
              className="slots-cal-col"
              style={{ backgroundSize: `100% ${HOUR_PX}px` }}
              onClick={(e) => clickEmpty(e, c)}
              data-testid={`col-${c.key}`}
            >
              {layout(colSlots).map(({ slot, lane, lanes }) => {
                const top = ((minutesOfDay(slot.start, tz) - minH * 60) / 60) * HOUR_PX;
                const endMin = campusDate(slot.end, tz) !== c.date ? 24 * 60 : minutesOfDay(slot.end, tz);
                const h = Math.max(((endMin - minutesOfDay(slot.start, tz)) / 60) * HOUR_PX, 18);
                const faded = slot.displayState === 'EXPIRED' || slot.displayState === 'PAST' || new Date(slot.end).getTime() <= now;
                const colour = colourBy?.get(slot.interviewer.id);
                return (
                  <button
                    type="button"
                    key={slot.id}
                    className={`slots-cal-slot st-${slot.status.toLowerCase()}${faded ? ' faded' : ''}`}
                    style={{
                      top,
                      height: h,
                      left: `calc(${(lane / lanes) * 100}% + 2px)`,
                      width: `calc(${100 / lanes}% - 4px)`,
                      borderLeftColor: colour,
                    }}
                    onClick={() => onSlotClick(slot)}
                    title={`${formatTime(slot.start, tz)}–${formatTime(slot.end, tz)} ${slot.interviewer.name} ${slot.status}`}
                  >
                    <span className="t">
                      {formatTime(slot.start, tz)}–{formatTime(slot.end, tz)}
                    </span>
                    {slot.booking && (
                      <span className="b">
                        {slot.booking.candidateName} · R{slot.booking.roundNumber}
                      </span>
                    )}
                    {colourBy && mode === 'week' && <span className="i">{slot.interviewer.name}</span>}
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
      {colourBy && mode === 'week' && (
        <div className="slots-legend" aria-label="Interviewer legend">
          {interviewers.map((iv) => (
            <span key={iv.id}>
              <i style={{ background: colourBy.get(iv.id) }} /> {iv.name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function dayLabel(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** Side-by-side lanes for overlapping slots in one column (different interviewers, or cancelled ones). */
function layout(slots: Slot[]): Array<{ slot: Slot; lane: number; lanes: number }> {
  const sorted = [...slots].sort((a, b) => a.start.localeCompare(b.start));
  const out: Array<{ slot: Slot; lane: number; lanes: number }> = [];
  let group: Array<{ slot: Slot; lane: number; lanes: number }> = [];
  let laneEnds: string[] = [];
  let groupEnd = '';
  const flush = () => {
    for (const g of group) g.lanes = laneEnds.length;
    out.push(...group);
    group = [];
    laneEnds = [];
  };
  for (const s of sorted) {
    if (group.length && s.start >= groupEnd) flush();
    let lane = laneEnds.findIndex((e) => e <= s.start);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(s.end);
    } else laneEnds[lane] = s.end;
    group.push({ slot: s, lane, lanes: 1 });
    groupEnd = group.length === 1 || s.end > groupEnd ? s.end : groupEnd;
  }
  flush();
  return out;
}
