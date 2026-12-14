// HR dashboard API (T7.1, spec 07 §3.1 / §4). Read-only.
//   GET /dashboard/hr/today?date=&include_cancelled=
//   GET /dashboard/hr/candidate-states?date=
//   GET /dashboard/hr/candidates?date=&state=
//   GET /dashboard/hr/gate-rejections?from=&to=&limit=&cursor=
//   GET /dashboard/hr/gate-rejections/:id/files
import type { Request, Response, Router } from 'express';
import {
  ApiError,
  CANDIDATE_STATES,
  clock,
  db,
  noStore,
  requirePermission,
  storage,
  type CandidateState,
  type StoredFileRow,
} from '../../core';
import {
  cohortIds,
  dayBounds,
  decodeCursor,
  encodeCursor,
  filterHash,
  inPlaceholders,
  parseInstant,
  parseLimit,
  single,
  statesFor,
} from './common';

const REASON_LABELS: Record<string, string> = {
  FACE_MISMATCH: 'Face does not match registered photo',
  ID_DETAILS_MISMATCH: 'ID details do not match',
  NO_ID_PRESENTED: 'No ID presented',
  ID_DAMAGED_OR_SUSPECT: 'ID damaged or suspect',
  NOT_SCHEDULED: 'Not scheduled today',
  OTHER: 'Other',
};

function boolParam(v: unknown, field: string): boolean {
  const s = single(v);
  if (s === undefined || s === '') return false;
  if (['true', '1'].includes(s)) return true;
  if (['false', '0'].includes(s)) return false;
  throw ApiError.badRequest('VALIDATION_ERROR', { field }, `${field} must be true or false.`);
}

interface ScheduleRow {
  round_id: string;
  round_number: number;
  round_status: string;
  result: string | null;
  start_time: string;
  end_time: string;
  candidate_id: string;
  candidate_name: string;
  position: string;
  interviewer_id: string;
  interviewer_name: string;
  interviewer_active: number;
}

export function todaySchedule(date: string | undefined, includeCancelled: boolean) {
  const b = dayBounds(date);
  const rows = db.all<ScheduleRow>(
    `SELECT r.id AS round_id, r.round_number, r.status AS round_status, r.result,
            s.start_at AS start_time, s.end_at AS end_time,
            c.id AS candidate_id, c.full_name AS candidate_name, c.position,
            u.id AS interviewer_id, u.name AS interviewer_name, u.active AS interviewer_active
       FROM interview_rounds r
       JOIN slots s ON s.id = r.slot_id
       JOIN candidates c ON c.id = r.candidate_id
       JOIN users u ON u.id = s.interviewer_id
      WHERE s.start_at >= :start AND s.start_at < :end
      ORDER BY s.start_at, r.round_number, r.id`,
    { start: b.start, end: b.end },
  );
  const summary = { total: 0, scheduled: 0, completed: 0, no_show: 0, cancelled: 0 };
  for (const r of rows) {
    if (r.round_status === 'CANCELLED') summary.cancelled++;
    else summary.total++;
    if (r.round_status === 'SCHEDULED') summary.scheduled++;
    if (r.round_status === 'COMPLETED') summary.completed++;
    if (r.round_status === 'NO_SHOW') summary.no_show++;
  }
  const shown = includeCancelled ? rows : rows.filter((r) => r.round_status !== 'CANCELLED');
  const states = statesFor(shown.map((r) => r.candidate_id));
  return {
    date: b.date,
    generated_at: clock.nowIso(),
    rounds: shown.map((r) => ({
      round_id: r.round_id,
      round_number: r.round_number,
      round_status: r.round_status,
      result: r.round_status === 'COMPLETED' ? r.result : null,
      start_time: r.start_time,
      end_time: r.end_time,
      candidate: {
        id: r.candidate_id,
        name: r.candidate_name,
        position: r.position,
        derived_state: states.get(r.candidate_id)?.state ?? null,
      },
      interviewer: { id: r.interviewer_id, name: r.interviewer_name, active: r.interviewer_active === 1 },
    })),
    summary,
  };
}

export function candidateStateCounts(date: string | undefined) {
  const b = dayBounds(date);
  const ids = cohortIds(b.start, b.end);
  const states = statesFor(ids);
  const counts: Record<string, number> = { SCHEDULED: 0, CHECKED_IN: 0, INTERVIEW_COMPLETE: 0, CHECKED_OUT: 0, REJECTED_AT_GATE: 0 };
  for (const id of ids) {
    const s = states.get(id)?.state ?? 'UNSCHEDULED';
    counts[s] = (counts[s] ?? 0) + 1;
  }
  return { date: b.date, generated_at: clock.nowIso(), counts, total: ids.length };
}

export function cohortCandidates(date: string | undefined, state: CandidateState) {
  const b = dayBounds(date);
  const ids = cohortIds(b.start, b.end);
  const states = statesFor(ids);
  const matching = ids.filter((id) => (states.get(id)?.state ?? 'UNSCHEDULED') === state);
  if (matching.length === 0) return { date: b.date, state, items: [] };
  const people = db.all<{ id: string; full_name: string; position: string }>(
    `SELECT id, full_name, position FROM candidates WHERE id IN (${inPlaceholders(matching.length)})`,
    matching,
  );
  const next = db.all<{ candidate_id: string; next_start: string }>(
    `SELECT r.candidate_id, MIN(s.start_at) AS next_start FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
      WHERE r.status = 'SCHEDULED' AND r.candidate_id IN (${inPlaceholders(matching.length)})
      GROUP BY r.candidate_id`,
    matching,
  );
  const nextBy = new Map(next.map((n) => [n.candidate_id, n.next_start]));
  const lastIn = db.all<{ candidate_id: string; at: string }>(
    `SELECT candidate_id, MAX(checked_in_at) AS at FROM campus_visits WHERE candidate_id IN (${inPlaceholders(matching.length)}) GROUP BY candidate_id`,
    matching,
  );
  const inBy = new Map(lastIn.map((n) => [n.candidate_id, n.at]));
  const items = people
    .map((p) => {
      const v = states.get(p.id);
      return {
        id: p.id,
        name: p.full_name,
        position: p.position,
        derived_state: v?.state ?? 'UNSCHEDULED',
        next_round_start: nextBy.get(p.id) ?? null,
        checked_in_at: v?.checkedInAt ?? inBy.get(p.id) ?? null,
        completed_at: v?.interviewCompletedAt ?? null,
      };
    })
    .sort((a, b2) => a.name.localeCompare(b2.name));
  return { date: b.date, state, items };
}

interface RejectionRow {
  id: string;
  decided_at: string;
  candidate_id: string;
  candidate_name: string;
  position: string;
  guard_id: string;
  guard_name: string;
  reason_code: string | null;
  reason: string | null;
  live_photo_file_id: string | null;
  gate_id_file_id: string | null;
  files_purged_at: string | null;
  live_purged_at: string | null;
  gate_purged_at: string | null;
}

export function gateRejections(q: { from?: unknown; to?: unknown; limit?: unknown; cursor?: unknown }) {
  const now = clock.now();
  const fromRaw = single(q.from);
  const toRaw = single(q.to);
  const to = parseInstant(toRaw, 'to') ?? now;
  const from = parseInstant(fromRaw, 'from') ?? new Date(to.getTime() - 7 * 86_400_000);
  if (from.getTime() > to.getTime()) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'from' }, 'from must be before to.');
  if (to.getTime() - from.getTime() > 366 * 86_400_000) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'to', maxDays: 366 }, 'The range can be at most 366 days.');
  }
  const limit = parseLimit(single(q.limit), 20, 100);
  const hash = filterHash({ k: 'gate', from: fromRaw ?? null, to: toRaw ?? null });
  const cursor = decodeCursor(single(q.cursor), hash);
  const params: Record<string, string | number> = { from: from.toISOString(), to: to.toISOString(), limit: limit + 1 };
  let keyset = '';
  if (cursor) {
    keyset = 'AND (v.decided_at < :ct OR (v.decided_at = :ct AND v.id < :cid))';
    params.ct = cursor.t;
    params.cid = cursor.id;
  }
  const rows = db.all<RejectionRow>(
    `SELECT v.id, v.decided_at, c.id AS candidate_id, c.full_name AS candidate_name, c.position,
            g.id AS guard_id, g.name AS guard_name, v.reason_code, v.reason,
            v.live_photo_file_id, v.gate_id_file_id, v.files_purged_at,
            lf.purged_at AS live_purged_at, gf.purged_at AS gate_purged_at
       FROM verifications v
       JOIN candidates c ON c.id = v.candidate_id
       JOIN users g ON g.id = v.guard_id
       LEFT JOIN stored_files lf ON lf.id = v.live_photo_file_id
       LEFT JOIN stored_files gf ON gf.id = v.gate_id_file_id
      WHERE v.decision = 'REJECTED' AND v.decided_at >= :from AND v.decided_at < :to ${keyset}
      ORDER BY v.decided_at DESC, v.id DESC
      LIMIT :limit`,
    params,
  );
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    items: page.map((r) => {
      const live = r.live_photo_file_id && !r.live_purged_at;
      const gate = r.gate_id_file_id && !r.gate_purged_at;
      const available = !r.files_purged_at && !!(live || gate);
      const purgedAt = r.files_purged_at ?? maxIso(r.live_purged_at, r.gate_purged_at);
      return {
        verification_id: r.id,
        timestamp: r.decided_at,
        candidate: { id: r.candidate_id, name: r.candidate_name, position: r.position },
        guard: { id: r.guard_id, name: r.guard_name },
        reason_code: r.reason_code,
        reason: r.reason ?? (r.reason_code ? REASON_LABELS[r.reason_code] ?? r.reason_code : null),
        files_available: available,
        files_purged_at: available ? null : purgedAt,
      };
    }),
    next_cursor: more && last ? encodeCursor({ t: last.decided_at, id: last.id, d: 'o', h: hash }) : null,
  };
}

function maxIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

/** Signed links to the 4 images of a rejection (spec 07 §3.1). Each link issue is audited by M0's storage. */
export function rejectionFiles(req: Request, verificationId: string) {
  const v = db.get<{ id: string; candidate_id: string; live_photo_file_id: string | null; gate_id_file_id: string | null; files_purged_at: string | null }>(
    `SELECT id, candidate_id, live_photo_file_id, gate_id_file_id, files_purged_at FROM verifications WHERE id = ? AND decision = 'REJECTED'`,
    [verificationId],
  );
  if (!v) throw ApiError.notFound('NOT_FOUND', null, 'Gate rejection not found.');
  const c = db.get<{ registered_photo_file_id: string | null; id_document_file_id: string | null; files_purged_at: string | null }>(
    'SELECT registered_photo_file_id, id_document_file_id, files_purged_at FROM candidates WHERE id = ?',
    [v.candidate_id],
  );
  const user = req.user!;
  let lastPurged: string | null = v.files_purged_at ?? c?.files_purged_at ?? null;
  const link = (fileId: string | null | undefined): string | null => {
    if (!fileId) return null;
    const f = storage.get(fileId) as StoredFileRow | undefined;
    if (!f) return null;
    if (f.purged_at) {
      lastPurged = maxIso(lastPurged, f.purged_at);
      return null;
    }
    try {
      return storage.issueSignedUrl(fileId, user, { req }).url;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 410 || err.status === 404 || err.status === 403)) return null;
      throw err;
    }
  };
  const out = {
    live_photo_url: link(v.live_photo_file_id),
    gate_id_url: link(v.gate_id_file_id),
    registered_photo_url: link(c?.registered_photo_file_id),
    registered_id_url: link(c?.id_document_file_id),
    expires_at: null as string | null,
  };
  if (!out.live_photo_url && !out.gate_id_url && !out.registered_photo_url && !out.registered_id_url) {
    throw ApiError.gone('FILES_PURGED', { purged_at: lastPurged }, 'These files were deleted under the retention policy.');
  }
  const ttl = db.get<{ t: number }>('SELECT signed_url_ttl_seconds AS t FROM settings WHERE id = 1')?.t ?? 300;
  out.expires_at = new Date(clock.now().getTime() + ttl * 1000).toISOString();
  return out;
}

export function registerHrRoutes(router: Router): void {
  const guard = requirePermission('dashboard.hr');

  router.get('/dashboard/hr/today', guard, (req: Request, res: Response) => {
    noStore(res);
    res.json(todaySchedule(single(req.query.date), boolParam(req.query.include_cancelled, 'include_cancelled')));
  });

  router.get('/dashboard/hr/candidate-states', guard, (req, res) => {
    noStore(res);
    res.json(candidateStateCounts(single(req.query.date)));
  });

  router.get('/dashboard/hr/candidates', guard, (req, res) => {
    const state = single(req.query.state);
    if (!state || !(CANDIDATE_STATES as readonly string[]).includes(state)) {
      throw ApiError.badRequest('VALIDATION_ERROR', { field: 'state', allowed: CANDIDATE_STATES }, 'Unknown state.');
    }
    noStore(res);
    res.json(cohortCandidates(single(req.query.date), state as CandidateState));
  });

  router.get('/dashboard/hr/gate-rejections', guard, (req, res) => {
    noStore(res);
    res.json(gateRejections(req.query));
  });

  router.get('/dashboard/hr/gate-rejections/:id/files', guard, (req, res) => {
    noStore(res);
    res.json(rejectionFiles(req, String(req.params.id)));
  });
}
