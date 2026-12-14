// In-app alerts service (spec 06 §3.3, §6). Short polling: GET /api/alerts every 15 s on security screens.

import type { AuthUser } from '../../core';
import { ApiError, audit, clock, db, parseJson } from '../../core';
import type { Request } from 'express';

export interface AlertRow {
  id: string;
  type: 'OVERSTAY';
  audience_role: string;
  candidate_id: string | null;
  campus_visit_id: string | null;
  title: string;
  body: string;
  data: string;
  dedupe_key: string;
  created_at: string;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
  resolved_at: string | null;
  resolved_reason: string | null;
}

export interface AlertDto {
  id: string;
  type: 'OVERSTAY';
  audienceRole: string;
  visitId: string | null;
  candidateId: string | null;
  candidateName: string | null;
  title: string;
  body: string;
  minutesSinceCompletion: number | null;
  completedAt: string | null;
  checkedInAt: string | null;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedByName: string | null;
  resolvedAt: string | null;
  resolvedReason: string | null;
  open: boolean;
}

type Joined = AlertRow & { candidate_name: string | null; ack_name: string | null };

function toDto(r: Joined, now: Date): AlertDto {
  const data = parseJson<{ completedAt?: string; checkedInAt?: string; minutesSinceCompletion?: number }>(r.data, {});
  const anchors = [data.completedAt, data.checkedInAt].filter((x): x is string => !!x).map((x) => new Date(x).getTime());
  const anchor = anchors.length ? Math.max(...anchors) : null;
  const end = r.resolved_at ? new Date(r.resolved_at).getTime() : now.getTime();
  return {
    id: r.id,
    type: r.type,
    audienceRole: r.audience_role,
    visitId: r.campus_visit_id,
    candidateId: r.candidate_id,
    candidateName: r.candidate_name,
    title: r.title,
    body: r.body,
    minutesSinceCompletion: anchor !== null ? Math.max(0, Math.floor((end - anchor) / 60_000)) : (data.minutesSinceCompletion ?? null),
    completedAt: data.completedAt ?? null,
    checkedInAt: data.checkedInAt ?? null,
    createdAt: r.created_at,
    acknowledgedAt: r.acknowledged_at,
    acknowledgedBy: r.acknowledged_by,
    acknowledgedByName: r.ack_name,
    resolvedAt: r.resolved_at,
    resolvedReason: r.resolved_reason,
    open: !r.acknowledged_at && !r.resolved_at,
  };
}

const SELECT = `SELECT a.*, c.full_name AS candidate_name, u.name AS ack_name
                  FROM in_app_alerts a
                  LEFT JOIN candidates c ON c.id = a.candidate_id
                  LEFT JOIN users u ON u.id = a.acknowledged_by`;

/** Roles whose alerts a user may see: SECURITY → own audience; ADMIN → all. */
function audienceFilter(user: AuthUser): { sql: string; params: Record<string, string> } {
  if (user.role === 'ADMIN') return { sql: '1 = 1', params: {} };
  return { sql: 'a.audience_role = :role', params: { role: user.role } };
}

export interface ListAlertsQuery {
  status: 'open' | 'all';
  since?: string;
  limit: number;
}

export function listAlerts(user: AuthUser, q: ListAlertsQuery): AlertDto[] {
  const aud = audienceFilter(user);
  const where = [aud.sql];
  const params: Record<string, string | number> = { ...aud.params, limit: q.limit };
  if (q.status === 'open') where.push('a.acknowledged_at IS NULL AND a.resolved_at IS NULL');
  else {
    // "all": the last 24 h of alerts plus anything still open.
    where.push('(a.created_at >= :recent OR (a.acknowledged_at IS NULL AND a.resolved_at IS NULL))');
    params.recent = new Date(clock.now().getTime() - 86_400_000).toISOString();
  }
  if (q.since) {
    where.push('a.created_at > :since');
    params.since = q.since;
  }
  const rows = db.all<Joined>(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY a.created_at DESC LIMIT :limit`, params);
  const now = clock.now();
  return rows.map((r) => toDto(r, now));
}

export function countOpenAlerts(user: AuthUser): number {
  const aud = audienceFilter(user);
  return (
    db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM in_app_alerts a WHERE ${aud.sql} AND a.acknowledged_at IS NULL AND a.resolved_at IS NULL`, aud.params)?.n ??
    0
  );
}

/** Acknowledge (idempotent: a repeat ack returns the alert unchanged). Audited once. */
export function acknowledgeAlert(user: AuthUser, id: string, req?: Request): AlertDto {
  const aud = audienceFilter(user);
  const existing = db.get<Joined>(`${SELECT} WHERE a.id = :id AND ${aud.sql}`, { id, ...aud.params });
  if (!existing) throw ApiError.notFound('ALERT_NOT_FOUND');
  if (!existing.acknowledged_at) {
    db.transaction(() => {
      const now = clock.nowIso();
      const r = db.run('UPDATE in_app_alerts SET acknowledged_at = ?, acknowledged_by = ? WHERE id = ? AND acknowledged_at IS NULL', [now, user.id, id]);
      if (r.changes > 0) {
        audit.log(
          {
            action: 'ALERT_ACKNOWLEDGED',
            entityType: 'InAppAlert',
            entityId: id,
            actorId: user.id,
            actorRole: user.role,
            candidateId: existing.candidate_id,
            details: { campusVisitId: existing.campus_visit_id, type: existing.type },
          },
          req,
        );
      }
    });
  }
  const row = db.get<Joined>(`${SELECT} WHERE a.id = :id`, { id })!;
  return toDto(row, clock.now());
}
