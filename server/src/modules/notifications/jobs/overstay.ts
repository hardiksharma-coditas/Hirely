// Overstay checker (spec 06 §7, foundation §4.5). State-based: interview complete AND checked in AND not
// checked out AND now ≥ max(completed_at, checked_in_at) + threshold → one in-app alert per visit
// (+ optional OVERSTAY_SECURITY emails). Exactly once: conditional UPDATE on overstay_alert_sent_at IS NULL,
// plus the UNIQUE alert dedupe_key.

import { randomUUID } from 'node:crypto';
import { audit, clock, config, db, getSettings } from '../../../core';
import { formatDate, formatTime, zoneLabel } from '../email/format';
import { createNotification } from '../outbox';
import { resolveAlertsForVisit } from '../consumers';
import { securityRecipients } from '../recipients';
import { runJob, type JobBodyResult, type JobResult } from './runner';

interface DueRow {
  visit_id: string;
  candidate_id: string;
  candidate_name: string;
  checked_in_at: string;
  interview_completed_at: string;
  anchor: string;
}

/** Job body: scan and alert. Exported for tests that want to bypass the lock. */
export function overstayCheckOnce(now: Date = clock.now()): JobBodyResult {
  const s = getSettings();
  const threshold = s.overstayThresholdMinutes;
  const tz = s.campusTimezone;
  const nowIso = now.toISOString();
  const thresholdMs = threshold * 60_000;
  // ISO-8601 UTC strings compare lexicographically; the threshold arithmetic is done in JS on `now`.
  const latestAnchor = new Date(now.getTime() - thresholdMs).toISOString();
  const rows = db.all<DueRow>(
    `SELECT v.id AS visit_id, v.candidate_id, c.full_name AS candidate_name, v.checked_in_at, c.interview_completed_at,
            MAX(c.interview_completed_at, v.checked_in_at) AS anchor
       FROM campus_visits v JOIN candidates c ON c.id = v.candidate_id
      WHERE v.checked_out_at IS NULL
        AND v.overstay_alert_sent_at IS NULL
        AND c.interview_completed_at IS NOT NULL
        AND MAX(c.interview_completed_at, v.checked_in_at) <= :latest
      ORDER BY c.interview_completed_at
      LIMIT 500`,
    { latest: latestAnchor },
  );

  let alerted = 0;
  let emails = 0;
  for (const r of rows) {
    const minutes = Math.floor((now.getTime() - new Date(r.anchor).getTime()) / 60_000);
    db.transaction(() => {
      const upd = db.run(
        `UPDATE campus_visits SET overstay_alert_sent_at = ?, updated_at = ? WHERE id = ? AND overstay_alert_sent_at IS NULL AND checked_out_at IS NULL`,
        [nowIso, nowIso, r.visit_id],
      );
      if (upd.changes === 0) return; // someone else alerted, or the candidate checked out
      const data = {
        minutesSinceCompletion: minutes,
        completedAt: r.interview_completed_at,
        checkedInAt: r.checked_in_at,
        thresholdMinutes: threshold,
      };
      const ins = db.run(
        `INSERT INTO in_app_alerts (id, type, audience_role, candidate_id, campus_visit_id, title, body, data, dedupe_key, created_at)
         VALUES (?, 'OVERSTAY', 'SECURITY', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
        [
          randomUUID(),
          r.candidate_id,
          r.visit_id,
          `Still on campus: ${r.candidate_name}`,
          `${r.candidate_name} finished their interview ${minutes} min ago and has not checked out.`,
          JSON.stringify(data),
          `OVERSTAY:${r.visit_id}`,
          nowIso,
        ],
      );
      if (ins.changes > 0) alerted++;
      if (s.overstayEmailEnabled) {
        const label = zoneLabel(tz);
        const vars = {
          candidate_name: r.candidate_name,
          checked_in_time: `${formatDate(r.checked_in_at, tz)}, ${formatTime(r.checked_in_at, tz)} ${label}`,
          completed_time: `${formatDate(r.interview_completed_at, tz)}, ${formatTime(r.interview_completed_at, tz)} ${label}`,
          minutes_since_completion: minutes,
          app_link: `${config.appBaseUrl.replace(/\/+$/, '')}/security`,
          sender_name: s.emailSenderName,
        };
        for (const rec of securityRecipients()) {
          const id = createNotification({
            templateKey: 'OVERSTAY_SECURITY',
            recipientAddress: rec.address,
            recipientUserId: rec.userId,
            recipientRole: 'SECURITY',
            candidateId: r.candidate_id,
            entityType: 'CampusVisit',
            entityId: r.visit_id,
            variables: vars,
            dedupePrefix: `overstay:${r.visit_id}`,
          });
          if (id) emails++;
        }
      }
      audit.log({
        action: 'OVERSTAY_ALERT_RAISED',
        entityType: 'CampusVisit',
        entityId: r.visit_id,
        actorType: 'SYSTEM',
        candidateId: r.candidate_id,
        details: { candidateId: r.candidate_id, minutesSinceCompletion: minutes, threshold },
      });
    });
  }

  // Self-heal: resolve alerts whose visit was checked out without a visit.checked_out event reaching us.
  const stale = db.all<{ campus_visit_id: string; checked_out_at: string }>(
    `SELECT a.campus_visit_id, v.checked_out_at FROM in_app_alerts a JOIN campus_visits v ON v.id = a.campus_visit_id
      WHERE a.resolved_at IS NULL AND v.checked_out_at IS NOT NULL`,
  );
  let resolved = 0;
  for (const st of stale) resolved += db.transaction(() => resolveAlertsForVisit(st.campus_visit_id, st.checked_out_at));

  return { counts: { scanned: rows.length, alerted, emails, resolved } };
}

/** Overstay job under its lock (lease = 2 × interval), with a JobRun row. */
export function runOverstayCheck(now: Date = clock.now()): Promise<JobResult> {
  const interval = Math.max(10, getSettings().overstayCheckIntervalSeconds);
  return runJob('overstay', overstayCheckOnce, { now, leaseMs: interval * 2000 });
}
