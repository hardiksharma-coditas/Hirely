// Admin dashboard API (T7.2, spec 07 §3.2 / §5). Counts only — no candidate PII (decision D8).
//   GET /dashboard/admin/summary
import type { Router } from 'express';
import { clock, db, noStore, parseJson, requirePermission, ROLES, type Role } from '../../core';
import { cohortIds, dayBounds, statesFor } from './common';

/** "Last retention purge" is amber after this many hours. */
export const PURGE_STALE_HOURS = 26;

interface PurgeInfo {
  at: string | null;
  filesDeleted: number | null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Latest purge run: M6's JobRun first, then the RETENTION_PURGE_RUN / FILES_PURGED audit entries. */
export function lastPurgeRun(): PurgeInfo {
  const run = db.get<{ finished_at: string | null; started_at: string; counts: string }>(
    `SELECT finished_at, started_at, counts FROM job_runs
      WHERE (job_name LIKE '%purge%' OR job_name LIKE '%retention%') AND status IN ('SUCCESS','PARTIAL')
      ORDER BY started_at DESC LIMIT 1`,
  );
  const auditRun = db.get<{ occurred_at: string; metadata: string | null }>(
    `SELECT occurred_at, metadata FROM audit_log WHERE action = 'RETENTION_PURGE_RUN' ORDER BY occurred_at DESC, id DESC LIMIT 1`,
  );
  const fromRun: PurgeInfo | null = run
    ? (() => {
        const c = parseJson<Record<string, unknown>>(run.counts, {});
        return { at: run.finished_at ?? run.started_at, filesDeleted: num(c.files_deleted) ?? num(c.filesDeleted) ?? null };
      })()
    : null;
  const fromAudit: PurgeInfo | null = auditRun
    ? (() => {
        const d = parseJson<Record<string, unknown>>(auditRun.metadata, {});
        const counts = (d.counts ?? {}) as Record<string, unknown>;
        return {
          at: auditRun.occurred_at,
          filesDeleted: num(d.files_deleted) ?? num(d.filesDeleted) ?? num(counts.files_deleted) ?? num(counts.filesDeleted) ?? null,
        };
      })()
    : null;
  const best = [fromRun, fromAudit].filter((x): x is PurgeInfo => !!x && !!x.at).sort((a, b) => (a.at! < b.at! ? 1 : -1))[0];
  if (best) return best;
  // Fallback: the latest FILES_PURGED entry (per-candidate rows) at least tells when the job last purged.
  const filesPurged = db.get<{ occurred_at: string }>(`SELECT occurred_at FROM audit_log WHERE action = 'FILES_PURGED' ORDER BY occurred_at DESC LIMIT 1`);
  return { at: filesPurged?.occurred_at ?? null, filesDeleted: null };
}

export function adminSummary() {
  const now = clock.now();
  const nowIso = now.toISOString();

  // Users
  const byRole = Object.fromEntries(ROLES.map((r) => [r, { active: 0, inactive: 0 }])) as Record<Role, { active: number; inactive: number }>;
  for (const row of db.all<{ role: Role; active: number; n: number }>('SELECT role, active, COUNT(*) AS n FROM users GROUP BY role, active')) {
    if (!byRole[row.role]) continue;
    if (row.active === 1) byRole[row.role].active += row.n;
    else byRole[row.role].inactive += row.n;
  }
  const totalActive = Object.values(byRole).reduce((s, v) => s + v.active, 0);
  const totalInactive = Object.values(byRole).reduce((s, v) => s + v.inactive, 0);
  const recent = db
    .all<{ id: string; name: string; role: Role; active: number; created_at: string }>(
      'SELECT id, name, role, active, created_at FROM users ORDER BY created_at DESC, id DESC LIMIT 5',
    )
    .map((u) => ({ id: u.id, name: u.name, role: u.role, active: u.active === 1, created_at: u.created_at }));

  // Settings (read-only summary)
  const s = db.get<{
    overstay_threshold_minutes: number;
    retention_days: number;
    email_sender_address: string | null;
    email_sender_name: string;
    campus_timezone: string;
    campus_name: string;
    updated_at: string;
    updated_by: string | null;
    updater_name: string | null;
  }>(
    `SELECT s.overstay_threshold_minutes, s.retention_days, s.email_sender_address, s.email_sender_name, s.campus_timezone,
            s.campus_name, s.updated_at, s.updated_by, u.name AS updater_name
       FROM settings s LEFT JOIN users u ON u.id = s.updated_by WHERE s.id = 1`,
  );
  const settings = s
    ? {
        overstay_threshold_minutes: s.overstay_threshold_minutes,
        retention_days: s.retention_days,
        email_sender: s.email_sender_address,
        email_sender_name: s.email_sender_name,
        timezone: s.campus_timezone,
        campus_name: s.campus_name,
        updated_at: s.updated_at,
        updated_by: s.updated_by ? { id: s.updated_by, name: s.updater_name ?? null } : null,
      }
    : null;

  // Ops (counts only)
  const today = dayBounds(undefined);
  const roundsToday =
    db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
        WHERE r.status <> 'CANCELLED' AND s.start_at >= ? AND s.start_at < ?`,
      [today.start, today.end],
    )?.n ?? 0;
  const candidatesToday = cohortIds(today.start, today.end).length;
  const open = db.all<{ candidate_id: string; overstay_alert_sent_at: string | null }>(
    'SELECT candidate_id, overstay_alert_sent_at FROM campus_visits WHERE checked_out_at IS NULL AND checked_in_at IS NOT NULL',
  );
  const openStates = statesFor(open.map((o) => o.candidate_id));
  const doneStillOnCampus = open.filter((o) => openStates.get(o.candidate_id)?.state === 'INTERVIEW_COMPLETE').length;
  const overstayAlerted = open.filter((o) => !!o.overstay_alert_sent_at).length;
  const rejections = (from: string, to: string) =>
    db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM verifications WHERE decision = 'REJECTED' AND decided_at >= ? AND decided_at < ?`, [from, to])?.n ?? 0;
  const purge = lastPurgeRun();
  const purgeStale = !purge.at || now.getTime() - new Date(purge.at).getTime() > PURGE_STALE_HOURS * 3_600_000;

  return {
    users: { by_role: byRole, total_active: totalActive, total_inactive: totalInactive, recent },
    settings,
    ops: {
      rounds_today: roundsToday,
      candidates_today: candidatesToday,
      on_campus_now: open.length,
      done_still_on_campus: doneStillOnCampus,
      overstay_alerted_open: overstayAlerted,
      gate_rejections_today: rejections(today.start, today.end),
      gate_rejections_7d: rejections(new Date(now.getTime() - 7 * 86_400_000).toISOString(), new Date(now.getTime() + 1).toISOString()),
      last_purge_run_at: purge.at,
      last_purge_files_deleted: purge.filesDeleted,
      last_purge_stale: purgeStale,
    },
    generated_at: nowIso,
  };
}

export function registerAdminRoutes(router: Router): void {
  router.get('/dashboard/admin/summary', requirePermission('dashboard.admin'), (_req, res) => {
    noStore(res);
    res.json(adminSummary());
  });
}
