// /availability — interviewer "My availability" (own slots) and HR "All slots" (spec 02 §5.1).
// Filters live in the URL query string so views can be bookmarked or shared.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useAuth } from '../../core/auth';
import { errorMessage } from '../../core/api';
import { formatDate, formatTime, timezoneLabel } from '../../../../shared/time';
import type { SlotStatus } from '../../../../shared/enums';
import { slotApi, type Interviewer, type Slot, type SlotList } from './slotApi';
import { addDays, durationLabel, presetRange, startOfWeek, todayCampus, type RangePreset } from './slotTime';
import { SlotCalendar, interviewerColour } from './SlotCalendar';
import { CreateSlotDialog, type CreateDefaults } from './CreateSlotDialog';
import { SlotPanel } from './SlotPanel';
import './slots.css';

const ALL_STATUSES: SlotStatus[] = ['FREE', 'BOOKED', 'CANCELLED'];
const PAGE_SIZE = 50;

export function AvailabilityPage() {
  const auth = useAuth();
  const tz = auth.timezone;
  const isHr = auth.user?.role === 'HR';
  const me = auth.user;
  const [params, setParams] = useSearchParams();
  const today = todayCampus(tz);

  // ── URL state
  const view = params.get('view') === 'list' ? 'list' : 'calendar';
  const calMode = params.get('cal') === 'day' ? 'day' : 'week';
  const anchor = params.get('date') || today;
  const preset = (params.get('range') as RangePreset) || 'next7';
  const statusParam = params.getAll('status').filter((s): s is SlotStatus => (ALL_STATUSES as string[]).includes(s));
  const statuses = statusParam.length ? statusParam : (['FREE', 'BOOKED'] as SlotStatus[]);
  const selectedIv = isHr ? params.getAll('interviewer') : [];
  const page = Math.max(1, Number(params.get('page')) || 1);

  const update = useCallback(
    (changes: Record<string, string | string[] | null>, resetPage = true) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(changes)) {
            next.delete(k);
            if (Array.isArray(v)) v.forEach((x) => next.append(k, x));
            else if (v !== null && v !== '') next.set(k, v);
          }
          if (resetPage && !('page' in changes)) next.delete('page');
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  // ── interviewers
  const [interviewers, setInterviewers] = useState<Interviewer[]>([]);
  useEffect(() => {
    slotApi
      .interviewers(isHr)
      .then((r) => setInterviewers(r.items))
      .catch(() => setInterviewers([]));
  }, [isHr]);

  // ── range for the current view
  const weekStart = startOfWeek(anchor);
  const range = useMemo(() => {
    if (view === 'calendar') return calMode === 'week' ? { from: weekStart, to: addDays(weekStart, 6) } : { from: anchor, to: anchor };
    return presetRange(preset, today, { from: params.get('from') ?? undefined, to: params.get('to') ?? undefined });
  }, [view, calMode, weekStart, anchor, preset, today, params]);

  // ── data
  const [data, setData] = useState<SlotList | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const reload = () => setReloadKey((k) => k + 1);
  const statusKey = statuses.join(',');
  const ivKey = selectedIv.join(',');

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    slotApi
      .list(
        {
          interviewerId: selectedIv.length ? selectedIv : undefined,
          from: range.from,
          to: range.to,
          status: statuses,
          page: view === 'list' ? page : 1,
          pageSize: view === 'list' ? PAGE_SIZE : 200,
        },
        ctl.signal,
      )
      .then((d) => setData(d))
      .catch((err) => {
        if (!ctl.signal.aborted) setError(errorMessage(err));
      })
      .finally(() => {
        if (!ctl.signal.aborted) setLoading(false);
      });
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range.from, range.to, statusKey, ivKey, page, view, reloadKey]);

  // ── dialogs
  const [createDefaults, setCreateDefaults] = useState<CreateDefaults | null>(null);
  const [selected, setSelected] = useState<Slot | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tzLabel = timezoneLabel(new Date(), tz);
  const shownInterviewers = isHr ? (selectedIv.length ? interviewers.filter((i) => selectedIv.includes(i.id)) : interviewers) : me ? [{ id: me.id, name: 'Me', active: true }] : [];
  const colourBy = useMemo(() => {
    if (!isHr) return null;
    const ids = new Set((data?.items ?? []).map((s) => s.interviewer.id));
    if (selectedIv.length > 1 || (selectedIv.length === 0 && ids.size > 1)) {
      const m = new Map<string, string>();
      interviewers.forEach((iv, i) => m.set(iv.id, interviewerColour(i)));
      return m;
    }
    return null;
  }, [isHr, data, selectedIv.length, interviewers]);
  const legendInterviewers = selectedIv.length ? shownInterviewers : interviewers.filter((iv) => data?.items.some((s) => s.interviewer.id === iv.id));
  const nameOf = (id: string | null) => {
    if (!id) return '—';
    if (id === me?.id) return 'You';
    return interviewers.find((i) => i.id === id)?.name ?? (isHr ? 'Another user' : 'HR');
  };

  function openCreate(date = today, start = '10:00', interviewerId?: string) {
    setCreateDefaults({ date, start, interviewerId: interviewerId ?? (selectedIv.length === 1 ? selectedIv[0] : undefined) });
  }

  function onEmptyClick(date: string, hhmm: string, interviewerId?: string) {
    if (date < today) return; // past days: nothing to create (the server validates precisely)
    openCreate(date, hhmm, isHr ? interviewerId : undefined);
  }

  const items = data?.items ?? [];
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div className="slots-page">
      <header className="slots-header">
        <h1>{isHr ? 'All slots' : 'My availability'}</h1>
        <button type="button" className="primary" onClick={() => openCreate()}>
          + Create slot
        </button>
      </header>

      {browserTz !== tz && (
        <div className="slots-banner" role="status">
          Times are shown in campus time ({tzLabel}, {tz}). Your browser is set to {browserTz}.
        </div>
      )}

      <div className="slots-toolbar">
        <div className="slots-seg" role="group" aria-label="View">
          <button type="button" className={view === 'calendar' ? 'on' : ''} onClick={() => update({ view: null })}>
            Calendar
          </button>
          <button type="button" className={view === 'list' ? 'on' : ''} onClick={() => update({ view: 'list' })}>
            List
          </button>
        </div>

        {isHr ? (
          <label className="slots-filter">
            Interviewer
            <select
              multiple
              value={selectedIv}
              onChange={(e) => update({ interviewer: Array.from(e.target.selectedOptions).map((o) => o.value) })}
              aria-label="Interviewer filter"
            >
              {interviewers.map((iv) => (
                <option key={iv.id} value={iv.id}>
                  {iv.name}
                  {iv.active ? '' : ' (inactive)'}
                </option>
              ))}
            </select>
            {selectedIv.length > 0 && (
              <button type="button" className="link" onClick={() => update({ interviewer: [] })}>
                All
              </button>
            )}
          </label>
        ) : (
          <span className="slots-filter">Interviewer: Me</span>
        )}

        {view === 'calendar' ? (
          <div className="slots-filter slots-nav">
            <div className="slots-seg" role="group" aria-label="Calendar mode">
              <button type="button" className={calMode === 'week' ? 'on' : ''} onClick={() => update({ cal: null })}>
                Week
              </button>
              <button type="button" className={calMode === 'day' ? 'on' : ''} onClick={() => update({ cal: 'day' })}>
                Day
              </button>
            </div>
            <button type="button" aria-label="Previous" onClick={() => update({ date: addDays(anchor, calMode === 'week' ? -7 : -1) })}>
              ‹
            </button>
            <button type="button" onClick={() => update({ date: null })}>
              Today
            </button>
            <button type="button" aria-label="Next" onClick={() => update({ date: addDays(anchor, calMode === 'week' ? 7 : 1) })}>
              ›
            </button>
            <input type="date" value={anchor} onChange={(e) => update({ date: e.target.value })} aria-label="Go to date" />
          </div>
        ) : (
          <div className="slots-filter">
            <select value={preset} onChange={(e) => update({ range: e.target.value })} aria-label="Date range">
              <option value="today">Today</option>
              <option value="week">This week</option>
              <option value="next7">Next 7 days</option>
              <option value="custom">Custom</option>
            </select>
            {preset === 'custom' && (
              <>
                <input type="date" value={range.from} onChange={(e) => update({ from: e.target.value })} aria-label="From" />
                <span>–</span>
                <input type="date" value={range.to} onChange={(e) => update({ to: e.target.value })} aria-label="To" />
              </>
            )}
          </div>
        )}

        <fieldset className="slots-filter slots-status">
          <legend>Status</legend>
          {ALL_STATUSES.map((s) => (
            <label key={s}>
              <input
                type="checkbox"
                checked={statuses.includes(s)}
                onChange={(e) => {
                  const next = e.target.checked ? [...statuses, s] : statuses.filter((x) => x !== s);
                  update({ status: next.length ? next : ['FREE', 'BOOKED'] });
                }}
              />{' '}
              {s.charAt(0) + s.slice(1).toLowerCase()}
            </label>
          ))}
        </fieldset>
      </div>

      <p className="slots-range">
        {formatDate(`${range.from}T12:00:00Z`, 'UTC')}
        {range.to !== range.from && <> – {formatDate(`${range.to}T12:00:00Z`, 'UTC')}</>} · {tzLabel}
        {loading && <span className="slots-loading"> · Loading…</span>}
      </p>

      {toast && (
        <div className="slots-info" role="status" onAnimationEnd={() => setToast(null)}>
          {toast}
        </div>
      )}
      {error && (
        <div className="slots-error" role="alert">
          {error}
        </div>
      )}

      <div className={`slots-content${selected ? ' with-panel' : ''}`}>
        <div className="slots-main">
          {view === 'calendar' ? (
            <>
              <SlotCalendar
                tz={tz}
                mode={calMode}
                anchor={anchor}
                weekStart={weekStart}
                slots={items}
                interviewers={calMode === 'day' ? (isHr && selectedIv.length ? shownInterviewers : []) : legendInterviewers}
                colourBy={colourBy}
                canCreate
                onSlotClick={setSelected}
                onEmptyClick={onEmptyClick}
              />
              {data && data.total > data.items.length && (
                <p className="slots-hint">Showing the first {data.items.length} of {data.total} slots. Narrow the filters to see all.</p>
              )}
            </>
          ) : items.length === 0 && !loading ? (
            <div className="slots-empty">
              <p>No slots match these filters.</p>
              <button type="button" className="primary" onClick={() => openCreate()}>
                Create slot
              </button>
            </div>
          ) : (
            <>
              <table className="slots-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Start–End</th>
                    <th>Duration</th>
                    {isHr && <th>Interviewer</th>}
                    <th>Status</th>
                    <th>Candidate / Round</th>
                    <th>Notes</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((s) => (
                    <tr key={s.id} className={s.displayState === 'EXPIRED' || s.displayState === 'PAST' ? 'faded' : undefined}>
                      <td>{formatDate(s.start, tz)}</td>
                      <td>
                        {formatTime(s.start, tz)}–{formatTime(s.end, tz)}
                      </td>
                      <td>{durationLabel(s.start, s.end)}</td>
                      {isHr && (
                        <td>
                          {s.interviewer.name}
                          {s.interviewer.active ? '' : ' (inactive)'}
                        </td>
                      )}
                      <td>
                        <span className={`slots-badge st-${s.displayState.toLowerCase()}`}>{s.displayState}</span>
                      </td>
                      <td>{s.booking ? `${s.booking.candidateName} · R${s.booking.roundNumber}` : '—'}</td>
                      <td className="notes">{s.notes ?? ''}</td>
                      <td>
                        <button type="button" className="link" onClick={() => setSelected(s)}>
                          Open
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {totalPages > 1 && (
                <div className="slots-pager">
                  <button type="button" disabled={page <= 1} onClick={() => update({ page: String(page - 1) }, false)}>
                    Previous
                  </button>
                  <span>
                    Page {page} of {totalPages} ({data?.total} slots)
                  </span>
                  <button type="button" disabled={page >= totalPages} onClick={() => update({ page: String(page + 1) }, false)}>
                    Next
                  </button>
                </div>
              )}
            </>
          )}
        </div>
        {selected && (
          <SlotPanel
            key={`${selected.id}:${selected.version}`}
            slot={selected}
            tz={tz}
            isHr={isHr}
            nameOf={nameOf}
            onClose={() => setSelected(null)}
            onChanged={() => reload()}
          />
        )}
      </div>

      {createDefaults && (
        <CreateSlotDialog
          tz={tz}
          isHr={isHr}
          interviewers={interviewers}
          defaults={createDefaults}
          onClose={() => setCreateDefaults(null)}
          onCreated={(n) => {
            setCreateDefaults(null);
            setToast(n === 1 ? 'Slot created.' : `${n} slots created.`);
            reload();
          }}
        />
      )}
    </div>
  );
}
