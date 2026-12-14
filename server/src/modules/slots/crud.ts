// Slot CRUD business logic (spec 02 §4.2, §6, §7). Route handlers in index.ts are thin wrappers.

import { randomUUID } from 'node:crypto';
import {
  ApiError,
  audit,
  campusDate,
  campusDayRange,
  campusTimezone,
  clock,
  db,
  isConstraintError,
  zonedParts,
  zonedTimeToUtc,
} from '../../core';
import type { AuthUser, SlotStatus } from '../../core';
import { cascadeCancelRound, scheduledRoundForSlot } from './cascade';
import { getSlotRow, type Slot } from './service';

export const MIN_DURATION_MIN = 15;
export const MAX_DURATION_MIN = 8 * 60;
export const MAX_AHEAD_DAYS = 90;
export const MAX_RANGE_DAYS = 62;
export const MAX_BATCH = 50;

// ───────── DTO ─────────

export interface SlotBookingDto {
  roundId: string;
  candidateId: string;
  candidateName: string;
  roundNumber: number;
  roundStatus: string;
}

export interface SlotDto {
  id: string;
  interviewer: { id: string; name: string; active: boolean };
  start: string;
  end: string;
  status: SlotStatus;
  displayState: SlotStatus | 'EXPIRED' | 'PAST';
  notes: string | null;
  version: number;
  booking: SlotBookingDto | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  cancelledBy: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  campusTimezone: string;
}

interface SlotJoinRow extends Slot {
  interviewer_name: string;
  interviewer_active: number;
  round_id: string | null;
  candidate_id: string | null;
  candidate_name: string | null;
  round_number: number | null;
  round_status: string | null;
}

const SELECT_JOIN = `
  SELECT s.*, u.name AS interviewer_name, u.active AS interviewer_active,
         r.id AS round_id, r.candidate_id AS candidate_id, c.full_name AS candidate_name,
         r.round_number AS round_number, r.status AS round_status
    FROM slots s
    JOIN users u ON u.id = s.interviewer_id
    LEFT JOIN interview_rounds r ON r.slot_id = s.id AND r.status <> 'CANCELLED'
    LEFT JOIN candidates c ON c.id = r.candidate_id`;

export function displayState(status: SlotStatus, startAt: string, endAt: string, nowIso = clock.nowIso()): SlotDto['displayState'] {
  if (status === 'FREE' && startAt <= nowIso) return 'EXPIRED';
  if (status === 'BOOKED' && endAt <= nowIso) return 'PAST';
  return status;
}

function toDto(r: SlotJoinRow, tz: string, nowIso: string): SlotDto {
  return {
    id: r.id,
    interviewer: { id: r.interviewer_id, name: r.interviewer_name, active: r.interviewer_active === 1 },
    start: r.start_at,
    end: r.end_at,
    status: r.status,
    displayState: displayState(r.status, r.start_at, r.end_at, nowIso),
    notes: r.notes,
    version: r.version,
    booking:
      r.status === 'BOOKED' && r.round_id
        ? {
            roundId: r.round_id,
            candidateId: r.candidate_id!,
            candidateName: r.candidate_name ?? '',
            roundNumber: r.round_number ?? 0,
            roundStatus: r.round_status ?? '',
          }
        : null,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    cancelledBy: r.cancelled_by,
    cancelledAt: r.cancelled_at,
    cancelReason: r.cancel_reason,
    campusTimezone: tz,
  };
}

export function loadSlotDto(id: string): SlotDto | undefined {
  const row = db.get<SlotJoinRow>(`${SELECT_JOIN} WHERE s.id = ?`, [id]);
  return row ? toDto(row, campusTimezone(), clock.nowIso()) : undefined;
}

// ───────── scoping ─────────

export const isHr = (u: AuthUser) => u.role === 'HR';

/** Load a slot the user may see. Interviewers get 404 for someone else's slot (no id probing). */
export function loadScopedSlot(user: AuthUser, id: string): Slot {
  const slot = getSlotRow(id);
  if (!slot || (!isHr(user) && slot.interviewer_id !== user.id)) {
    throw ApiError.notFound('SLOT_NOT_FOUND', { slotId: id }, 'Slot not found.');
  }
  return slot;
}

/** Interviewer id a create/list request targets: HR must name one; an interviewer may only name self. */
function resolveCreateInterviewer(user: AuthUser, interviewerId: string | undefined): string {
  if (isHr(user)) {
    if (!interviewerId) throw ApiError.badRequest('VALIDATION_ERROR', { fields: [{ path: 'interviewerId', message: 'Required', code: 'required' }] });
    return interviewerId;
  }
  if (interviewerId && interviewerId !== user.id) throw ApiError.forbidden('FORBIDDEN', null, 'You can only manage your own slots.');
  return user.id;
}

function assertActiveInterviewer(interviewerId: string): void {
  const u = db.get<{ role: string; active: number }>('SELECT role, active FROM users WHERE id = ?', [interviewerId]);
  if (!u || u.role !== 'INTERVIEWER' || u.active !== 1) {
    throw ApiError.unprocessable('INVALID_INTERVIEWER', { interviewerId }, 'The interviewer was not found, is not an interviewer, or is inactive.');
  }
}

// ───────── time validation (§6.1) ─────────

export interface TimeIssue {
  code: 'VALIDATION_ERROR' | 'SLOT_IN_PAST';
  message: string;
}

/** Validate a slot's [start, end). Returns the first problem, or null. Inputs are ISO strings with an offset. */
export function checkTimes(startIso: string, endIso: string, tz: string, now: Date): TimeIssue | null {
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return { code: 'VALIDATION_ERROR', message: 'Invalid date-time.' };
  if (end.getTime() <= start.getTime()) return { code: 'VALIDATION_ERROR', message: 'End must be after start.' };
  const minutes = (end.getTime() - start.getTime()) / 60_000;
  if (minutes < MIN_DURATION_MIN || minutes > MAX_DURATION_MIN) {
    return { code: 'VALIDATION_ERROR', message: `Duration must be between ${MIN_DURATION_MIN} minutes and ${MAX_DURATION_MIN / 60} hours.` };
  }
  for (const d of [start, end]) {
    const p = zonedParts(d, tz);
    if (d.getUTCSeconds() !== 0 || d.getUTCMilliseconds() !== 0 || p.minute % 5 !== 0) {
      return { code: 'VALIDATION_ERROR', message: 'Start and end must be on 5-minute boundaries.' };
    }
  }
  if (campusDate(start, tz) !== campusDate(new Date(end.getTime() - 1), tz)) {
    return { code: 'VALIDATION_ERROR', message: 'A slot cannot cross midnight (campus time).' };
  }
  if (start.getTime() <= now.getTime()) return { code: 'SLOT_IN_PAST', message: 'The slot must start in the future.' };
  if (start.getTime() > now.getTime() + MAX_AHEAD_DAYS * 86_400_000) {
    return { code: 'VALIDATION_ERROR', message: `Slots can be created at most ${MAX_AHEAD_DAYS} days ahead.` };
  }
  return null;
}

function throwTimeIssue(issue: TimeIssue): never {
  if (issue.code === 'SLOT_IN_PAST') throw ApiError.unprocessable('SLOT_IN_PAST', null, issue.message);
  throw ApiError.badRequest('VALIDATION_ERROR', { fields: [{ path: 'start', message: issue.message, code: 'custom' }] }, issue.message);
}

// ───────── overlap ─────────

export interface Conflict {
  id: string;
  start: string;
  end: string;
  status: SlotStatus;
}

export function findConflicts(interviewerId: string, startAt: string, endAt: string, excludeId?: string): Conflict[] {
  return db
    .all<{ id: string; start_at: string; end_at: string; status: SlotStatus }>(
      `SELECT id, start_at, end_at, status FROM slots
        WHERE interviewer_id = ? AND status <> 'CANCELLED' AND start_at < ? AND ? < end_at AND id <> ?
        ORDER BY start_at`,
      [interviewerId, endAt, startAt, excludeId ?? ''],
    )
    .map((r) => ({ id: r.id, start: r.start_at, end: r.end_at, status: r.status }));
}

function overlapError(conflicts: Conflict[]): ApiError {
  return ApiError.conflict('SLOT_OVERLAP', { conflicts }, 'This slot overlaps another slot of the same interviewer.');
}

const iso = (s: string) => new Date(s).toISOString();

// ───────── create ─────────

export interface SlotInput {
  start: string;
  end: string;
  notes?: string | null;
}

function insertSlot(interviewerId: string, input: SlotInput, actorId: string, via: 'single' | 'batch'): string {
  const id = randomUUID();
  const now = clock.nowIso();
  const startAt = iso(input.start);
  const endAt = iso(input.end);
  try {
    db.run(
      `INSERT INTO slots (id, interviewer_id, start_at, end_at, status, notes, created_by, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 'FREE', ?, ?, ?, ?, 1)`,
      [id, interviewerId, startAt, endAt, normNotes(input.notes), actorId, now, now],
    );
  } catch (err) {
    if (isConstraintError(err, 'SLOT_OVERLAP')) throw overlapError(findConflicts(interviewerId, startAt, endAt));
    throw err;
  }
  audit.log({
    actorId,
    action: 'SLOT_CREATED',
    entityType: 'Slot',
    entityId: id,
    details: { interviewerId, start: startAt, end: endAt, via },
  });
  return id;
}

function normNotes(n: string | null | undefined): string | null {
  if (n === undefined || n === null) return null;
  const t = n.trim();
  return t === '' ? null : t;
}

export function createSlot(user: AuthUser, body: SlotInput & { interviewerId?: string }): SlotDto {
  const interviewerId = resolveCreateInterviewer(user, body.interviewerId);
  const tz = campusTimezone();
  const issue = checkTimes(body.start, body.end, tz, clock.now());
  if (issue) throwTimeIssue(issue);
  assertActiveInterviewer(interviewerId);
  const id = db.transaction(() => {
    const conflicts = findConflicts(interviewerId, iso(body.start), iso(body.end));
    if (conflicts.length) throw overlapError(conflicts);
    return insertSlot(interviewerId, body, user.id, 'single');
  });
  return loadSlotDto(id)!;
}

export function createSlotsBatch(user: AuthUser, body: { interviewerId?: string; slots: SlotInput[] }): SlotDto[] {
  const interviewerId = resolveCreateInterviewer(user, body.interviewerId);
  assertActiveInterviewer(interviewerId);
  const tz = campusTimezone();
  const now = clock.now();
  const errors: Array<{ index: number; code: string; message: string; conflicts?: Conflict[] }> = [];
  const items = body.slots.map((s, index) => ({ ...s, index, startAt: '', endAt: '' }));
  for (const it of items) {
    const issue = checkTimes(it.start, it.end, tz, now);
    if (issue) errors.push({ index: it.index, code: issue.code, message: issue.message });
    else {
      it.startAt = iso(it.start);
      it.endAt = iso(it.end);
    }
  }
  const valid = items.filter((it) => it.startAt);
  // overlaps inside the batch
  for (let i = 0; i < valid.length; i++) {
    for (let j = 0; j < i; j++) {
      if (valid[j].startAt < valid[i].endAt && valid[i].startAt < valid[j].endAt) {
        errors.push({ index: valid[i].index, code: 'SLOT_OVERLAP', message: `Overlaps item ${valid[j].index + 1} of this batch.` });
        break;
      }
    }
  }
  return db.transaction(() => {
    // overlaps with existing slots
    for (const it of valid) {
      const conflicts = findConflicts(interviewerId, it.startAt, it.endAt);
      if (conflicts.length) errors.push({ index: it.index, code: 'SLOT_OVERLAP', message: 'Overlaps an existing slot.', conflicts });
    }
    if (errors.length) {
      errors.sort((a, b) => a.index - b.index);
      const codes = new Set(errors.map((e) => e.code));
      const details = { errors };
      if (codes.has('VALIDATION_ERROR')) throw ApiError.badRequest('VALIDATION_ERROR', details, 'Some slots are invalid.');
      if (codes.has('SLOT_IN_PAST')) throw ApiError.unprocessable('SLOT_IN_PAST', details, 'Some slots start in the past.');
      throw ApiError.conflict('SLOT_OVERLAP', details, 'Some slots overlap.');
    }
    const ids = items.map((it) => insertSlot(interviewerId, it, user.id, 'batch'));
    return ids.map((id) => loadSlotDto(id)!);
  });
}

// ───────── update ─────────

function assertModifiable(slot: Slot, version: number): void {
  if (slot.status === 'CANCELLED') throw ApiError.conflict('SLOT_CANCELLED', { slotId: slot.id }, 'This slot is cancelled.');
  if (slot.start_at <= clock.nowIso()) throw ApiError.unprocessable('SLOT_IN_PAST', { slotId: slot.id }, 'This slot has already started and is read-only.');
  if (slot.version !== version) throw ApiError.conflict('VERSION_CONFLICT', { slotId: slot.id, currentVersion: slot.version }, 'This slot changed since you opened it.');
}

export function updateSlot(user: AuthUser, id: string, body: { version: number; start?: string; end?: string; notes?: string | null }): SlotDto {
  return db.transaction(() => {
    const slot = loadScopedSlot(user, id);
    assertModifiable(slot, body.version);
    const newStart = body.start !== undefined ? iso(body.start) : slot.start_at;
    const newEnd = body.end !== undefined ? iso(body.end) : slot.end_at;
    const timeChanged = newStart !== slot.start_at || newEnd !== slot.end_at;
    if (timeChanged && slot.status === 'BOOKED') {
      throw ApiError.conflict('SLOT_BOOKED', { slotId: id }, 'A booked slot cannot be moved. Use "Reschedule round" instead.');
    }
    if (timeChanged) {
      const issue = checkTimes(newStart, newEnd, campusTimezone(), clock.now());
      if (issue) throwTimeIssue(issue);
      const conflicts = findConflicts(slot.interviewer_id, newStart, newEnd, id);
      if (conflicts.length) throw overlapError(conflicts);
    }
    const newNotes = body.notes !== undefined ? normNotes(body.notes) : slot.notes;
    if (!timeChanged && newNotes === slot.notes) return loadSlotDto(id)!; // nothing to change
    let res;
    try {
      res = db.run(
        `UPDATE slots SET start_at = ?, end_at = ?, notes = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? AND status = ?`,
        [newStart, newEnd, newNotes, clock.nowIso(), id, body.version, slot.status],
      );
    } catch (err) {
      if (isConstraintError(err, 'SLOT_OVERLAP')) throw overlapError(findConflicts(slot.interviewer_id, newStart, newEnd, id));
      throw err;
    }
    if (res.changes !== 1) throw ApiError.conflict('VERSION_CONFLICT', { slotId: id }, 'This slot changed since you opened it.');
    audit.log({
      actorId: user.id,
      action: 'SLOT_UPDATED',
      entityType: 'Slot',
      entityId: id,
      details: {
        before: { start: slot.start_at, end: slot.end_at, notes: slot.notes },
        after: { start: newStart, end: newEnd, notes: newNotes },
      },
    });
    return loadSlotDto(id)!;
  });
}

// ───────── cancel ─────────

export function cancelSlot(user: AuthUser, id: string, body: { version: number; reason: string; cascade?: boolean }): SlotDto {
  if (body.cascade === true && !isHr(user)) throw ApiError.forbidden('FORBIDDEN', null, 'Only HR can cancel a booked slot and its round.');
  return db.transaction(() => {
    const slot = loadScopedSlot(user, id);
    assertModifiable(slot, body.version);
    let roundId: string | null = null;
    if (slot.status === 'BOOKED') {
      if (!isHr(user)) throw ApiError.forbidden('FORBIDDEN', { slotId: id }, 'This slot is booked. Contact HR to reschedule or cancel.');
      if (body.cascade !== true) {
        throw ApiError.conflict('SLOT_BOOKED', { slotId: id }, 'This slot is booked. Cancel with cascade to also cancel the round.');
      }
      roundId = scheduledRoundForSlot(id)?.id ?? null;
    }
    const now = clock.nowIso();
    const res = db.run(
      `UPDATE slots SET status = 'CANCELLED', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ? AND status = ?`,
      [now, user.id, body.reason, now, id, body.version, slot.status],
    );
    if (res.changes !== 1) throw ApiError.conflict('VERSION_CONFLICT', { slotId: id }, 'This slot changed since you opened it.');
    audit.log({
      actorId: user.id,
      action: 'SLOT_CANCELLED',
      entityType: 'Slot',
      entityId: id,
      details: { reason: body.reason, priorStatus: slot.status, cascade: body.cascade === true, roundId },
    });
    if (roundId) cascadeCancelRound(roundId, body.reason, user.id);
    return loadSlotDto(id)!;
  });
}

// ───────── list ─────────

export interface ListQuery {
  interviewerIds: string[];
  from?: string;
  to?: string;
  statuses: SlotStatus[];
  bookableOnly: boolean;
  page: number;
  pageSize: number;
  sort: 'start' | '-start';
}

/** Parse a `from`/`to` value: 'YYYY-MM-DD' (campus day; `to` is inclusive of that day) or ISO date-time with an offset. */
function boundary(v: string, tz: string, which: 'from' | 'to'): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const r = campusDayRange(v, tz);
    return which === 'from' ? r.start : r.end;
  }
  return new Date(v);
}

export function listSlots(user: AuthUser, q: ListQuery): { items: SlotDto[]; page: number; pageSize: number; total: number; from: string; to: string; campusTimezone: string } {
  let interviewerIds = q.interviewerIds;
  if (!isHr(user)) {
    if (interviewerIds.some((i) => i !== user.id)) throw ApiError.forbidden('FORBIDDEN', null, 'You can only view your own slots.');
    interviewerIds = [user.id];
  }
  const tz = campusTimezone();
  const now = clock.now();
  const today = campusDate(now, tz);
  const from = q.from ? boundary(q.from, tz, 'from') : zonedTimeToUtc(today, tz);
  let to: Date;
  if (q.to) to = boundary(q.to, tz, 'to');
  else {
    const [y, m, d] = today.split('-').map(Number);
    const plus = new Date(Date.UTC(y, m - 1, d + 7));
    to = campusDayRange(plus.toISOString().slice(0, 10), tz).end;
  }
  const fields = (msg: string) => ApiError.badRequest('VALIDATION_ERROR', { fields: [{ path: 'to', message: msg, code: 'custom' }] }, msg);
  if (to.getTime() <= from.getTime()) throw fields('`to` must be after `from`.');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000 + 3_600_000) throw fields(`The date range can be at most ${MAX_RANGE_DAYS} days.`);

  const where: string[] = ['s.start_at >= :from', 's.start_at < :to'];
  const params: Record<string, string | number> = { from: from.toISOString(), to: to.toISOString() };
  if (interviewerIds.length) {
    where.push(`s.interviewer_id IN (${interviewerIds.map((_, i) => `:iid${i}`).join(', ')})`);
    interviewerIds.forEach((v, i) => (params[`iid${i}`] = v));
  }
  if (q.bookableOnly) {
    where.push(`s.status = 'FREE'`, 's.start_at > :now', 'u.active = 1');
    params.now = now.toISOString();
  } else {
    const statuses = q.statuses.length ? q.statuses : (['FREE', 'BOOKED'] as SlotStatus[]);
    where.push(`s.status IN (${statuses.map((_, i) => `:st${i}`).join(', ')})`);
    statuses.forEach((v, i) => (params[`st${i}`] = v));
  }
  const whereSql = where.join(' AND ');
  const total =
    db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM slots s JOIN users u ON u.id = s.interviewer_id WHERE ${whereSql}`,
      params,
    )?.n ?? 0;
  const rows = db.all<SlotJoinRow>(
    `${SELECT_JOIN} WHERE ${whereSql} ORDER BY s.start_at ${q.sort === '-start' ? 'DESC' : 'ASC'}, s.id LIMIT :limit OFFSET :offset`,
    { ...params, limit: q.pageSize, offset: (q.page - 1) * q.pageSize },
  );
  const nowIso = now.toISOString();
  return {
    items: rows.map((r) => toDto(r, tz, nowIso)),
    page: q.page,
    pageSize: q.pageSize,
    total,
    from: from.toISOString(),
    to: to.toISOString(),
    campusTimezone: tz,
  };
}

/** Interviewers for filters and the create dialog. HR: every interviewer; an interviewer: only self. */
export function listInterviewers(user: AuthUser, includeInactive: boolean): Array<{ id: string; name: string; active: boolean }> {
  const rows = isHr(user)
    ? db.all<{ id: string; name: string; active: number }>(
        `SELECT id, name, active FROM users WHERE role = 'INTERVIEWER' ${includeInactive ? '' : 'AND active = 1'} ORDER BY name COLLATE NOCASE`,
      )
    : db.all<{ id: string; name: string; active: number }>(`SELECT id, name, active FROM users WHERE id = ?`, [user.id]);
  return rows.map((r) => ({ id: r.id, name: r.name, active: r.active === 1 }));
}
