// Shared helpers for the dashboards module (M7): day ranges, cursors, cohort query.
import { createHash } from 'node:crypto';
import {
  ApiError,
  campusDate,
  campusDayRange,
  campusTimezone,
  clock,
  db,
  getCandidateStateViews,
  type CandidateState,
  type CandidateStateView,
} from '../../core';

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Campus-local day: `date` (YYYY-MM-DD) or today. Returns its UTC bounds as ISO strings. */
export function dayBounds(date: string | undefined): { date: string; start: string; end: string; tz: string } {
  const tz = campusTimezone();
  if (date !== undefined && (!DAY_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'date' }, 'date must be YYYY-MM-DD.');
  }
  const ymd = date ?? campusDate(clock.now(), tz);
  const { start, end } = campusDayRange(ymd, tz);
  return { date: ymd, start: start.toISOString(), end: end.toISOString(), tz };
}

/** Parse an optional ISO date-time query value; throws VALIDATION_ERROR naming the field. */
export function parseInstant(value: unknown, field: string): Date | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value)) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field }, `${field} must be an ISO-8601 date-time.`);
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest('VALIDATION_ERROR', { field }, `${field} is not a valid date.`);
  return d;
}

export function parseLimit(value: unknown, def: number, max: number): number {
  if (value === undefined || value === '') return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'limit', min: 1, max }, `limit must be between 1 and ${max}.`);
  }
  return n;
}

export function single(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.length ? String(value[value.length - 1]) : undefined;
  if (value === undefined || value === null) return undefined;
  return String(value);
}

export function many(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
}

// ───────── keyset cursors: base64url JSON { t, id, d, h } ─────────

export interface Cursor {
  t: string;
  id: string;
  /** 'o' = older (next page), 'n' = newer (previous page). */
  d: 'o' | 'n';
  /** Hash of the filter set the cursor belongs to. */
  h: string;
}

export function filterHash(filters: unknown): string {
  return createHash('sha256').update(JSON.stringify(filters)).digest('base64url').slice(0, 16);
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

export function decodeCursor(raw: string | undefined, hash: string): Cursor | null {
  if (!raw) return null;
  let c: Cursor;
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor;
  } catch {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'cursor' }, 'Malformed cursor.');
  }
  if (
    !c ||
    typeof c.t !== 'string' ||
    typeof c.id !== 'string' ||
    (c.d !== 'o' && c.d !== 'n') ||
    Number.isNaN(Date.parse(c.t))
  ) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'cursor' }, 'Malformed cursor.');
  }
  if (c.h !== hash) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'cursor' }, 'Cursor does not match these filters.');
  return c;
}

// ───────── today's cohort (spec 07 §4.2) ─────────

/**
 * Distinct candidates with a non-cancelled round whose slot starts in [start, end), plus candidates
 * with a verification or a campus check-in / check-out in that range.
 */
export function cohortIds(start: string, end: string): string[] {
  return db
    .all<{ id: string }>(
      `SELECT r.candidate_id AS id FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
        WHERE r.status <> 'CANCELLED' AND s.start_at >= :start AND s.start_at < :end
       UNION
       SELECT candidate_id FROM verifications WHERE decided_at >= :start AND decided_at < :end
       UNION
       SELECT candidate_id FROM campus_visits WHERE checked_in_at >= :start AND checked_in_at < :end
       UNION
       SELECT candidate_id FROM campus_visits WHERE checked_out_at >= :start AND checked_out_at < :end`,
      { start, end },
    )
    .map((r) => r.id);
}

/** Derived states (from M0) for a set of candidates. Never re-implements the rules. */
export function statesFor(ids: string[]): Map<string, CandidateStateView> {
  return getCandidateStateViews([...new Set(ids)], clock.now());
}

/** The tile states of spec 07 (UNSCHEDULED is reported too, so tiles always add up to the cohort). */
export const TILE_STATES: CandidateState[] = ['SCHEDULED', 'CHECKED_IN', 'INTERVIEW_COMPLETE', 'CHECKED_OUT', 'REJECTED_AT_GATE'];

export function inPlaceholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}
