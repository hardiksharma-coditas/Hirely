// Audit log read API (T7.3, spec 07 §3.3 / §6). Read-only except the AUDIT_LOG_EXPORTED entry.
//   GET /audit-logs                  list (filters + keyset pagination)
//   GET /audit-logs/filters          dropdown values
//   GET /audit-logs/export.csv       CSV export (ADMIN only, max 50,000 rows)
//   GET /audit-logs/:id              one entry
//
// Access: ADMIN (audit.read) and HR read-only (OQ-7 recommendation; HR is admitted through its
// 'dashboard.hr' key until shared/permissions.ts grants 'audit.read' to HR). Export stays ADMIN-only.
// ADMIN sees no candidate PII (D8): on candidate-related rows the label, summary and name/free-text
// detail keys are redacted. Nobody sees file URLs or storage keys.
import type { Request, Response, Router } from 'express';
import {
  ApiError,
  AUDIT_ACTIONS,
  AUDIT_ENTITY_TYPES,
  audit,
  campusTimezone,
  clock,
  db,
  isAuditAction,
  isUuid,
  noStore,
  parseJson,
  requirePermission,
  zonedParts,
  type AuditRow,
  type Role,
} from '../../core';
import { decodeCursor, encodeCursor, filterHash, inPlaceholders, many, parseInstant, parseLimit, single, type Cursor } from './common';

export const EXPORT_MAX_ROWS = 50_000;
export const MAX_RANGE_DAYS = 366;
const DAY_MS = 86_400_000;

/** Entity types whose rows describe a candidate (Admin sees no label / free text for them). */
const CANDIDATE_ENTITY_TYPES = new Set(['Candidate', 'Consent', 'InterviewRound', 'Verification', 'CampusVisit', 'StoredFile', 'Notification', 'InAppAlert']);

export interface AuditFilters {
  actorId?: string; // user id or 'SYSTEM'
  actions: string[];
  entityType?: string;
  entityId?: string;
  from: Date;
  to: Date;
  /** Raw params (for the cursor hash). */
  raw: Record<string, unknown>;
}

function knownEntityTypes(): string[] {
  const inDb = db.all<{ t: string }>('SELECT DISTINCT entity_type AS t FROM audit_log').map((r) => r.t);
  return [...new Set<string>([...AUDIT_ENTITY_TYPES, ...inDb])].sort();
}

export function parseFilters(q: Record<string, unknown>): AuditFilters {
  const actorId = single(q.actor_id);
  if (actorId !== undefined && actorId !== '' && actorId !== 'SYSTEM' && !isUuid(actorId)) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'actor_id' }, 'actor_id must be a user id or SYSTEM.');
  }
  const actions = [...new Set(many(q.action))].sort();
  const unknown = actions.filter((a) => !isAuditAction(a));
  if (unknown.length) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'action', unknown }, `Unknown action: ${unknown.join(', ')}`);
  const entityType = single(q.entity_type) || undefined;
  const entityId = single(q.entity_id) || undefined;
  if (entityType && !knownEntityTypes().includes(entityType)) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'entity_type' }, `Unknown entity type: ${entityType}`);
  }
  if (entityId && !entityType) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'entity_id' }, 'entity_id requires entity_type.');
  if (entityId && entityId.length > 100) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'entity_id' }, 'entity_id is too long.');
  const fromRaw = single(q.from) || undefined;
  const toRaw = single(q.to) || undefined;
  const now = clock.now();
  const to = parseInstant(toRaw, 'to') ?? new Date(now.getTime() + 1);
  const from = parseInstant(fromRaw, 'from') ?? new Date(to.getTime() - 7 * DAY_MS);
  if (from.getTime() > to.getTime()) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'from' }, 'from must be before to.');
  if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * DAY_MS) {
    throw ApiError.badRequest('VALIDATION_ERROR', { field: 'to', maxDays: MAX_RANGE_DAYS }, `The range can be at most ${MAX_RANGE_DAYS} days.`);
  }
  return {
    actorId: actorId || undefined,
    actions,
    entityType,
    entityId,
    from,
    to,
    raw: { actor_id: actorId || null, action: actions, entity_type: entityType ?? null, entity_id: entityId ?? null, from: fromRaw ?? null, to: toRaw ?? null },
  };
}

function whereClause(f: AuditFilters): { sql: string; params: Record<string, string | number> } {
  const where = ['a.occurred_at >= :from', 'a.occurred_at < :to'];
  const params: Record<string, string | number> = { from: f.from.toISOString(), to: f.to.toISOString() };
  if (f.actorId === 'SYSTEM') where.push(`a.actor_type = 'SYSTEM'`);
  else if (f.actorId) (where.push('a.actor_user_id = :actor'), (params.actor = f.actorId));
  if (f.actions.length) {
    const names = f.actions.map((_, i) => `:act${i}`);
    f.actions.forEach((a, i) => (params[`act${i}`] = a));
    where.push(`a.action IN (${names.join(', ')})`);
  }
  if (f.entityType) (where.push('a.entity_type = :etype'), (params.etype = f.entityType));
  if (f.entityId) (where.push('a.entity_id = :eid'), (params.eid = f.entityId));
  return { sql: where.join(' AND '), params };
}

// ───────── presentation ─────────

export interface Viewer {
  id: string;
  role: Role;
}

interface ActorInfo {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: number;
}

const FILE_KEY_RE = /(url|storagekey|filekey|signedlink|token)$/;
const PII_KEY_RE = /(name|feedback|note|notes|comment|position|reason|reasontext|summary|message|body|title)$/;

function normKey(k: string): string {
  return k.toLowerCase().replace(/[_-]/g, '');
}

/** Remove file links / keys (everyone) and, for redacted rows, names and free text. Codes are kept. */
export function cleanDetails(value: unknown, redactPii: boolean, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map((v) => cleanDetails(v, redactPii, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nk = normKey(k);
      if (FILE_KEY_RE.test(nk)) continue;
      if (redactPii && !nk.endsWith('code') && PII_KEY_RE.test(nk)) continue;
      out[k] = cleanDetails(v, redactPii, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && /\/api\/files\/|^https?:\/\//i.test(value)) return '[link removed]';
  return value;
}

function isCandidateRow(r: AuditRow): boolean {
  return !!r.candidate_id || CANDIDATE_ENTITY_TYPES.has(r.entity_type);
}

/** Best-effort labels, batched per entity type (one query per type per page). */
function entityLabels(rows: AuditRow[]): Map<string, string | null> {
  const ids = (type: string) => [...new Set(rows.filter((r) => r.entity_type === type && r.entity_id).map((r) => r.entity_id!))];
  const out = new Map<string, string | null>();
  const key = (t: string, id: string) => `${t}:${id}`;
  const fill = <T extends { id: string }>(type: string, sql: (ph: string) => string, label: (row: T) => string) => {
    const list = ids(type);
    if (!list.length) return;
    for (const row of db.all<T>(sql(inPlaceholders(list.length)), list)) out.set(key(type, row.id), label(row));
  };
  fill<{ id: string; name: string }>('Candidate', (ph) => `SELECT id, full_name AS name FROM candidates WHERE id IN (${ph})`, (r) => r.name);
  fill<{ id: string; name: string }>('User', (ph) => `SELECT id, name FROM users WHERE id IN (${ph})`, (r) => r.name);
  fill<{ id: string; name: string; n: number }>(
    'InterviewRound',
    (ph) => `SELECT r.id, c.full_name AS name, r.round_number AS n FROM interview_rounds r JOIN candidates c ON c.id = r.candidate_id WHERE r.id IN (${ph})`,
    (r) => `${r.name} — round ${r.n}`,
  );
  fill<{ id: string; name: string }>(
    'Verification',
    (ph) => `SELECT v.id, c.full_name AS name FROM verifications v JOIN candidates c ON c.id = v.candidate_id WHERE v.id IN (${ph})`,
    (r) => `${r.name} — gate verification`,
  );
  fill<{ id: string; name: string }>(
    'CampusVisit',
    (ph) => `SELECT v.id, c.full_name AS name FROM campus_visits v JOIN candidates c ON c.id = v.candidate_id WHERE v.id IN (${ph})`,
    (r) => `${r.name} — campus visit`,
  );
  fill<{ id: string; name: string; start_at: string }>(
    'Slot',
    (ph) => `SELECT s.id, u.name AS name, s.start_at FROM slots s JOIN users u ON u.id = s.interviewer_id WHERE s.id IN (${ph})`,
    (r) => `${r.name} — slot ${r.start_at.slice(0, 16).replace('T', ' ')} UTC`,
  );
  return out;
}

function actorMap(rows: AuditRow[]): Map<string, ActorInfo> {
  const ids = [...new Set(rows.map((r) => r.actor_user_id).filter((x): x is string => !!x))];
  if (!ids.length) return new Map();
  return new Map(
    db
      .all<ActorInfo>(`SELECT id, name, email, role, active FROM users WHERE id IN (${inPlaceholders(ids.length)})`, ids)
      .map((u) => [u.id, u]),
  );
}

export function presentRows(rows: AuditRow[], viewer: Viewer, opts: { withEmail?: boolean } = {}) {
  const actors = actorMap(rows);
  const labels = entityLabels(rows);
  const adminRedacts = viewer.role !== 'HR';
  return rows.map((r) => {
    const redact = adminRedacts && isCandidateRow(r);
    const a = r.actor_user_id ? actors.get(r.actor_user_id) : undefined;
    const actionLabel = (AUDIT_ACTIONS as Record<string, string>)[r.action] ?? r.action;
    const label = r.entity_id ? (labels.get(`${r.entity_type}:${r.entity_id}`) ?? null) : r.entity_type === 'Settings' ? 'Settings' : null;
    const details = cleanDetails(parseJson<Record<string, unknown> | null>(r.metadata, null), redact) as Record<string, unknown> | null;
    return {
      id: r.id,
      timestamp: r.occurred_at,
      actor:
        r.actor_type === 'SYSTEM' || !r.actor_user_id
          ? null
          : {
              id: r.actor_user_id,
              name: a?.name ?? null,
              role: r.actor_role ?? a?.role ?? null,
              active: a ? a.active === 1 : false,
              ...(opts.withEmail ? { email: a?.email ?? null } : {}),
            },
      action: r.action,
      action_label: actionLabel,
      entity: { type: r.entity_type, id: r.entity_id, label: redact ? null : label },
      candidate_id: r.candidate_id,
      summary: redact ? actionLabel : r.summary,
      details,
      redacted: redact,
    };
  });
}

// ───────── queries ─────────

export function listAuditLogs(q: Record<string, unknown>, viewer: Viewer) {
  const f = parseFilters(q);
  const limit = parseLimit(single(q.limit), 50, 100);
  const hash = filterHash(f.raw);
  const cursor = decodeCursor(single(q.cursor), hash);
  const w = whereClause(f);
  const params: Record<string, string | number> = { ...w.params, limit: limit + 1 };
  let keyset = '';
  let order = 'a.occurred_at DESC, a.id DESC';
  if (cursor) {
    params.ct = cursor.t;
    params.cid = cursor.id;
    if (cursor.d === 'o') keyset = 'AND (a.occurred_at < :ct OR (a.occurred_at = :ct AND a.id < :cid))';
    else {
      keyset = 'AND (a.occurred_at > :ct OR (a.occurred_at = :ct AND a.id > :cid))';
      order = 'a.occurred_at ASC, a.id ASC';
    }
  }
  let rows = db.all<AuditRow>(`SELECT a.* FROM audit_log a WHERE ${w.sql} ${keyset} ORDER BY ${order} LIMIT :limit`, params);
  const more = rows.length > limit;
  rows = rows.slice(0, limit);
  if (cursor?.d === 'n') rows.reverse();
  const first = rows[0];
  const last = rows[rows.length - 1];
  const make = (row: AuditRow, d: Cursor['d']) => encodeCursor({ t: row.occurred_at, id: row.id, d, h: hash });
  // Older page exists: going older and there were more, or going newer (we came from an older page).
  const hasOlder = cursor?.d === 'n' ? true : more;
  // Newer page exists: we came via an older cursor, or going newer and there were more.
  const hasNewer = cursor ? (cursor.d === 'o' ? true : more) : false;
  return {
    items: presentRows(rows, viewer),
    next_cursor: hasOlder && last ? make(last, 'o') : null,
    prev_cursor: hasNewer && first ? make(first, 'n') : null,
    from: f.from.toISOString(),
    to: f.to.toISOString(),
  };
}

export function getAuditLog(id: string, viewer: Viewer) {
  const row = db.get<AuditRow>('SELECT * FROM audit_log WHERE id = ?', [id]);
  if (!row) throw ApiError.notFound('NOT_FOUND', null, 'Audit entry not found.');
  return presentRows([row], viewer, { withEmail: true })[0];
}

export function auditFilterOptions() {
  return {
    actions: Object.entries(AUDIT_ACTIONS).map(([code, label]) => ({ code, label })),
    entity_types: knownEntityTypes(),
    actors: db
      .all<{ id: string; name: string; role: Role; active: number }>('SELECT id, name, role, active FROM users ORDER BY name COLLATE NOCASE, id')
      .map((u) => ({ id: u.id, name: u.name, role: u.role, active: u.active === 1 })),
  };
}

// ───────── CSV ─────────

/** Escape one CSV cell: neutralise formulas (= + - @ tab CR) with a leading ', then RFC 4180 quoting. */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

const pad = (n: number) => String(n).padStart(2, '0');
function localStamp(iso: string, tz: string): string {
  const p = zonedParts(iso, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

export const CSV_COLUMNS = ['id', 'timestamp_utc', 'timestamp_local', 'actor_id', 'actor_name', 'actor_role', 'action', 'entity_type', 'entity_id', 'details_json'];

export function exportAuditCsv(req: Request, res: Response): void {
  const viewer: Viewer = { id: req.user!.id, role: req.user!.role };
  const f = parseFilters(req.query as Record<string, unknown>);
  const w = whereClause(f);
  const count = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log a WHERE ${w.sql}`, w.params)?.n ?? 0;
  if (count > EXPORT_MAX_ROWS) {
    throw ApiError.unprocessable('EXPORT_TOO_LARGE', { count, max: EXPORT_MAX_ROWS }, `${count} rows match; narrow the filters (max ${EXPORT_MAX_ROWS}).`);
  }
  const tz = campusTimezone();
  const day = (d: Date) => localStamp(d.toISOString(), tz).slice(0, 10);
  noStore(res);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="audit-log_${day(f.from)}_${day(f.to)}.csv"`);
  res.write('﻿' + CSV_COLUMNS.join(',') + '\r\n');
  let written = 0;
  let cursor: { t: string; id: string } | null = null;
  // Stream in chunks of 1,000 rows (keyset), never the whole result in memory.
  for (;;) {
    const params: Record<string, string | number> = { ...w.params, limit: 1000 };
    let keyset = '';
    if (cursor) {
      keyset = 'AND (a.occurred_at < :ct OR (a.occurred_at = :ct AND a.id < :cid))';
      params.ct = cursor.t;
      params.cid = cursor.id;
    }
    const rows = db.all<AuditRow>(`SELECT a.* FROM audit_log a WHERE ${w.sql} ${keyset} ORDER BY a.occurred_at DESC, a.id DESC LIMIT :limit`, params);
    if (!rows.length) break;
    const items = presentRows(rows, viewer);
    let chunk = '';
    for (const it of items) {
      chunk +=
        [
          it.id,
          it.timestamp,
          localStamp(it.timestamp, tz),
          it.actor?.id ?? 'SYSTEM',
          it.actor ? (it.actor.name ?? '') : 'System',
          it.actor?.role ?? '',
          it.action,
          it.entity.type,
          it.entity.id ?? '',
          it.details ? JSON.stringify(it.details) : '',
        ]
          .map(csvCell)
          .join(',') + '\r\n';
    }
    res.write(chunk);
    written += rows.length;
    const last = rows[rows.length - 1];
    cursor = { t: last.occurred_at, id: last.id };
    if (rows.length < 1000) break;
  }
  audit.log(
    {
      action: 'AUDIT_LOG_EXPORTED',
      entityType: 'AuditLog',
      entityId: null,
      details: { filters: { ...f.raw, from: f.from.toISOString(), to: f.to.toISOString() }, row_count: written },
    },
    req,
  );
  res.end();
}

export function registerAuditRoutes(router: Router): void {
  // HR read-only access (OQ-7) via its dashboard key; ADMIN via audit.read.
  const canRead = requirePermission('audit.read', 'dashboard.hr');
  const viewerOf = (req: Request): Viewer => ({ id: req.user!.id, role: req.user!.role });

  router.get('/audit-logs', canRead, (req, res) => {
    noStore(res);
    res.json(listAuditLogs(req.query as Record<string, unknown>, viewerOf(req)));
  });
  router.get('/audit-logs/filters', canRead, (_req, res) => {
    noStore(res);
    res.json(auditFilterOptions());
  });
  router.get('/audit-logs/export.csv', requirePermission('audit.export'), (req, res) => {
    exportAuditCsv(req, res);
  });
  router.get('/audit-logs/:id', canRead, (req, res) => {
    noStore(res);
    res.json(getAuditLog(String(req.params.id), viewerOf(req)));
  });
}
