// Audit service (T0.7). Append-only (DB triggers block UPDATE/DELETE on audit_log).
//
//   audit.log({ actorId: req.user.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: slot.id,
//               details: { interviewerId, startAt } }, req);
//   audit.log({ actorType: 'SYSTEM', action: 'OVERSTAY_ALERT_RAISED', entityType: 'CampusVisit', entityId });
//
// Call it INSIDE the same db.transaction() as the change it records, so both commit or roll back
// together. Read-only events (denials, link issued) can be logged on their own.
// Deny-listed detail keys (email, phone, password, token, url, …) are stripped at any depth.

import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { Role } from '../../../shared/enums';
import { AUDIT_ACTIONS, isAuditAction, type AuditAction, type AuditEntityType } from './auditActions';
import { clock } from './clock';
import { db, parseJson } from './db';

export interface AuditEntry {
  action: AuditAction;
  entityType: AuditEntityType | (string & {});
  entityId?: string | null;
  /** Acting user id. Omit (or actorType 'SYSTEM') for background jobs. */
  actorId?: string | null;
  actorType?: 'USER' | 'SYSTEM';
  /** Role snapshot; looked up from users when omitted and actorId is set. */
  actorRole?: Role | null;
  /** Denormalised candidate id for "everything about this candidate" queries. */
  candidateId?: string | null;
  /** One-line human summary (no PII beyond staff names / candidate full name). Defaults to the catalogue label. */
  summary?: string;
  /** Structured details (stored as JSON in audit_log.metadata). */
  details?: Record<string, unknown> | null;
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

export interface AuditRow {
  id: string;
  occurred_at: string;
  actor_type: 'USER' | 'SYSTEM';
  actor_user_id: string | null;
  actor_role: Role | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  candidate_id: string | null;
  summary: string;
  metadata: string | null;
  request_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
}

export const AUDIT_DENYLIST = [
  'email',
  'phone',
  'password',
  'newpassword',
  'currentpassword',
  'temporarypassword',
  'passwordhash',
  'token',
  'csrftoken',
  'sessiontoken',
  'url',
  'signedurl',
  'file',
  'bytes',
  'buffer',
  'idnumber',
] as const;

const deny = new Set<string>(AUDIT_DENYLIST);

/** Remove deny-listed keys (case-insensitive, any depth) and drop Buffers. */
export function sanitizeDetails(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[depth]';
  if (value === null || value === undefined) return value ?? null;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => sanitizeDetails(v, depth + 1)).filter((v) => v !== undefined);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (deny.has(k.toLowerCase().replace(/[_-]/g, ''))) continue;
      const s = sanitizeDetails(v, depth + 1);
      if (s !== undefined) out[k] = s;
    }
    return out;
  }
  return value;
}

/** Pull request id / ip / user agent / actor from an Express request. */
export function auditContext(req: Request): Pick<AuditEntry, 'actorId' | 'actorRole' | 'requestId' | 'ip' | 'userAgent'> {
  return {
    actorId: req.user?.id ?? null,
    actorRole: req.user?.role ?? null,
    requestId: req.requestId ?? null,
    ip: req.ip ?? null,
    userAgent: (req.get('user-agent') ?? '').slice(0, 300) || null,
  };
}

function log(entry: AuditEntry, req?: Request): string {
  if (!isAuditAction(entry.action)) throw new Error(`Unknown audit action "${entry.action}". Add it to core/auditActions.ts.`);
  const ctx = req ? auditContext(req) : {};
  const actorId = entry.actorId !== undefined ? entry.actorId : (ctx.actorId ?? null);
  const actorType = entry.actorType ?? (actorId ? 'USER' : 'SYSTEM');
  let actorRole = entry.actorRole !== undefined ? entry.actorRole : (ctx.actorRole ?? null);
  if (actorId && !actorRole) {
    actorRole = db.get<{ role: Role }>('SELECT role FROM users WHERE id = ?', [actorId])?.role ?? null;
  }
  const details = entry.details ? (sanitizeDetails(entry.details) as Record<string, unknown>) : null;
  const id = randomUUID();
  db.run(
    `INSERT INTO audit_log (id, occurred_at, actor_type, actor_user_id, actor_role, action, entity_type, entity_id,
       candidate_id, summary, metadata, request_id, ip_address, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      clock.nowIso(),
      actorType,
      actorType === 'SYSTEM' ? null : actorId,
      actorType === 'SYSTEM' ? null : actorRole,
      entry.action,
      entry.entityType,
      entry.entityId ?? null,
      entry.candidateId ?? null,
      (entry.summary ?? AUDIT_ACTIONS[entry.action]).slice(0, 300),
      details ? JSON.stringify(details) : null,
      entry.requestId ?? ctx.requestId ?? null,
      entry.ip ?? ctx.ip ?? null,
      entry.userAgent ?? ctx.userAgent ?? null,
    ],
  );
  return id;
}

export interface AuditQuery {
  action?: AuditAction;
  entityType?: string;
  entityId?: string;
  candidateId?: string;
  actorId?: string;
  limit?: number;
}

/** Simple reader (newest first) — handy for tests. M7 builds the real viewer API. */
function find(q: AuditQuery = {}): Array<AuditRow & { details: Record<string, unknown> | null }> {
  const where: string[] = [];
  const params: Record<string, string | number> = {};
  if (q.action) (where.push('action = :action'), (params.action = q.action));
  if (q.entityType) (where.push('entity_type = :entityType'), (params.entityType = q.entityType));
  if (q.entityId) (where.push('entity_id = :entityId'), (params.entityId = q.entityId));
  if (q.candidateId) (where.push('candidate_id = :candidateId'), (params.candidateId = q.candidateId));
  if (q.actorId) (where.push('actor_user_id = :actorId'), (params.actorId = q.actorId));
  params.limit = q.limit ?? 1000;
  const rows = db.all<AuditRow>(
    `SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY occurred_at DESC, rowid DESC LIMIT :limit`,
    params,
  );
  return rows.map((r) => ({ ...r, details: parseJson<Record<string, unknown> | null>(r.metadata, null) }));
}

export const audit = { log, find, context: auditContext };
