// Retention purge (spec 06 §8, foundation §5.6). Daily. For each candidate with no SCHEDULED round, no open
// visit and last_activity_at + retention_days <= now (last_activity_at = latest slot end over ALL rounds,
// or latest gate verification), delete the registered photo/ID and all gate captures. DB rows are kept;
// stored_files.purged_at, verifications.files_purged_at and candidates.files_purged_at are set; audited.
// Delete-before-mark: a crash only causes a harmless re-delete on the next run.

import { audit, clock, db, getSettings, storage } from '../../../core';
import { runJob, type JobBodyResult, type JobResult } from './runner';

interface EligibleRow {
  id: string;
  rmax: string | null;
  vmax: string | null;
}

const BATCH = 200;
const TIME_BUDGET_MS = 60_000;

function errMsg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/** Candidates whose files are due for purge at `now`. */
export function eligibleCandidates(now: Date, retentionDays: number, exclude: Set<string> = new Set(), limit = BATCH): EligibleRow[] {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const rows = db.all<EligibleRow>(
    `SELECT * FROM (
       SELECT c.id,
              (SELECT MAX(s.end_at) FROM interview_rounds r JOIN slots s ON s.id = r.slot_id WHERE r.candidate_id = c.id) AS rmax,
              (SELECT MAX(v.decided_at) FROM verifications v WHERE v.candidate_id = c.id) AS vmax
         FROM candidates c
        WHERE (c.files_purged_at IS NULL
               OR EXISTS (SELECT 1 FROM verifications v WHERE v.candidate_id = c.id AND v.files_purged_at IS NULL)
               OR EXISTS (SELECT 1 FROM stored_files f WHERE f.candidate_id = c.id AND f.purged_at IS NULL AND f.superseded_at IS NULL))
          AND NOT EXISTS (SELECT 1 FROM interview_rounds r WHERE r.candidate_id = c.id AND r.status = 'SCHEDULED')
          AND NOT EXISTS (SELECT 1 FROM campus_visits cv WHERE cv.candidate_id = c.id AND cv.checked_out_at IS NULL)
     )
     WHERE MAX(COALESCE(rmax, vmax), COALESCE(vmax, rmax)) <= :cutoff
     ORDER BY id
     LIMIT :limit`,
    { cutoff, limit: limit + exclude.size },
  );
  return rows.filter((r) => !exclude.has(r.id)).slice(0, limit);
}

interface FileRef {
  id: string;
  kind: string;
  verification_id: string | null;
}

function filesOf(candidateId: string): { gate: FileRef[]; registered: FileRef[] } {
  const rows = db.all<FileRef>(
    `SELECT f.id, f.kind, f.verification_id FROM stored_files f
      WHERE f.purged_at IS NULL AND (
        f.candidate_id = :cid
        OR f.id IN (SELECT live_photo_file_id FROM verifications WHERE candidate_id = :cid)
        OR f.id IN (SELECT gate_id_file_id FROM verifications WHERE candidate_id = :cid)
        OR f.id IN (SELECT registered_photo_file_id FROM candidates WHERE id = :cid)
        OR f.id IN (SELECT id_document_file_id FROM candidates WHERE id = :cid))
      ORDER BY f.uploaded_at`,
    { cid: candidateId },
  );
  return { gate: rows.filter((r) => r.kind.startsWith('GATE_')), registered: rows.filter((r) => !r.kind.startsWith('GATE_')) };
}

/** Job body. Exported for tests that want to bypass the lock. */
export function retentionPurgeOnce(now: Date = clock.now()): JobBodyResult {
  const days = getSettings().retentionDays;
  const nowIso = now.toISOString();
  const started = Date.now();
  const attempted = new Set<string>();
  const counts = { eligible: 0, purged_candidates: 0, files_deleted: 0, failures: 0, superseded_deleted: 0 };

  for (;;) {
    const batch = eligibleCandidates(now, days, attempted);
    if (batch.length === 0) break;
    for (const cand of batch) {
      attempted.add(cand.id);
      counts.eligible++;
      const { gate, registered } = filesOf(cand.id);
      const deleted: string[] = [];
      let failed = false;
      // Gate captures first; registered files only once those are gone (storage marks the candidate
      // purged as soon as both registered files are deleted, so a gate failure must keep them).
      for (const group of [gate, registered]) {
        if (failed) break;
        for (const f of group) {
          try {
            const r = storage.delete(f.id, 'RETENTION');
            if (r.skipped) throw new Error(`Skipped: ${r.skipped}`);
            if (r.deleted) deleted.push(f.id);
          } catch (err) {
            failed = true;
            counts.failures++;
            audit.log({
              action: 'PURGE_FILE_FAILED',
              entityType: 'Candidate',
              entityId: cand.id,
              actorType: 'SYSTEM',
              candidateId: cand.id,
              details: { fileKind: f.kind, fileId: f.id, error: errMsg(err) },
            });
          }
        }
      }
      counts.files_deleted += deleted.length;
      if (failed) continue;
      db.transaction(() => {
        const verificationIds = db
          .all<{ id: string }>('SELECT id FROM verifications WHERE candidate_id = ? AND files_purged_at IS NULL', [cand.id])
          .map((v) => v.id);
        db.run('UPDATE verifications SET files_purged_at = ? WHERE candidate_id = ? AND files_purged_at IS NULL', [nowIso, cand.id]);
        db.run('UPDATE candidates SET files_purged_at = COALESCE(files_purged_at, ?) WHERE id = ?', [nowIso, cand.id]);
        audit.log({
          action: 'FILES_PURGED',
          entityType: 'Candidate',
          entityId: cand.id,
          actorType: 'SYSTEM',
          candidateId: cand.id,
          details: { filesDeleted: deleted.length, fileIds: deleted, verificationIds, retentionDays: days, lastActivityAt: maxIso(cand.rmax, cand.vmax) },
        });
      });
      counts.purged_candidates++;
    }
    if (Date.now() - started > TIME_BUDGET_MS) break;
  }

  // Superseded registered files (HR replaced a photo/ID): purge_after = supersede time.
  const superseded = db.all<{ id: string; kind: string; candidate_id: string | null }>(
    `SELECT id, kind, candidate_id FROM stored_files WHERE purged_at IS NULL AND superseded_at IS NOT NULL AND purge_after IS NOT NULL AND purge_after <= ? LIMIT ?`,
    [nowIso, BATCH],
  );
  for (const f of superseded) {
    try {
      const r = storage.delete(f.id, 'SUPERSEDED');
      if (!r.deleted) continue;
      counts.superseded_deleted++;
      audit.log({
        action: 'RETENTION_FILE_PURGED',
        entityType: 'StoredFile',
        entityId: f.id,
        actorType: 'SYSTEM',
        candidateId: f.candidate_id,
        details: { fileKind: f.kind, reason: 'SUPERSEDED' },
      });
    } catch (err) {
      counts.failures++;
      audit.log({
        action: 'PURGE_FILE_FAILED',
        entityType: 'StoredFile',
        entityId: f.id,
        actorType: 'SYSTEM',
        candidateId: f.candidate_id,
        details: { fileKind: f.kind, error: errMsg(err) },
      });
    }
  }

  return { counts, partial: counts.failures > 0 };
}

function maxIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

/** Purge job under its lock, with a JobRun row (SUCCESS / PARTIAL / FAILED). */
export function runRetentionPurge(now: Date = clock.now()): Promise<JobResult> {
  return runJob('purge', retentionPurgeOnce, { now, leaseMs: 30 * 60_000 });
}
