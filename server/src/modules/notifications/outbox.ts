// Notification outbox (spec 06 §3.2, §9.2–9.4): one row per message per recipient, deduplicated by
// dedupe_key; a sender worker claims due rows (per-row lease), renders the template, sends through the
// EmailSender port and records SENT / FAILED (backoff) / DEAD / SUPPRESSED.
// Recipient addresses are stored encrypted (recipient_email_enc) with a blind index (recipient_email_hash).

import { randomUUID } from 'node:crypto';
import type { Role } from '../../core';
import { audit, blindIndex, clock, config, db, decryptField, encryptField, getSettings, logger, parseJson } from '../../core';
import { isValidAddress, maskAddress } from './email/format';
import { appDomain, buildIcs, type IcsSpec } from './email/ics';
import { getEmailSender, PermanentError, type EmailAttachment } from './email/sender';
import { renderTemplate, type TemplateKey, type TemplateVars } from './email/templates';

export type NotificationStatus = 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'DEAD' | 'SUPPRESSED' | 'SKIPPED';

export interface NotificationRow {
  id: string;
  event_id: string | null;
  channel: 'EMAIL' | 'IN_APP' | 'SMS';
  template_key: TemplateKey;
  recipient_user_id: string | null;
  recipient_role: Role | null;
  recipient_email_enc: string | null;
  recipient_email_hash: string | null;
  candidate_id: string | null;
  round_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  variables: string;
  attachments: string | null;
  dedupe_key: string;
  status: NotificationStatus;
  attempts: number;
  next_attempt_at: string | null;
  locked_until: string | null;
  last_error: string | null;
  provider_message_id: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface NotificationAttachments {
  ics?: IcsSpec & { attendeeName?: string };
}

export interface NewNotification {
  eventId?: string | null;
  templateKey: TemplateKey;
  recipientAddress: string | null | undefined;
  recipientUserId?: string | null;
  recipientRole?: Role | null;
  candidateId?: string | null;
  roundId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  variables: TemplateVars;
  attachments?: NotificationAttachments | null;
  /** Prefix for the dedupe key; the recipient's blind index is appended. Default `${eventId}:${templateKey}`. */
  dedupePrefix?: string;
  /** Ordering timestamp (default now). Event-originated rows use the event's occurred_at. */
  createdAt?: string;
}

/** Retry schedule in minutes after attempt n (1-based): 1, 2, 4, 8, 16, 32, 60, 60 … (cap 60). */
export const BACKOFF_MINUTES = [1, 2, 4, 8, 16, 32, 60, 60];

export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = BACKOFF_MINUTES[Math.min(attempt, BACKOFF_MINUTES.length) - 1] ?? 60;
  const jitter = 1 + (random() * 2 - 1) * 0.1; // ±10 %
  return Math.round(base * 60_000 * jitter);
}

/** Is this row's FK target present? (Payloads can reference rows another test/seed removed.) */
function existsRow(table: 'candidates' | 'interview_rounds' | 'users', id: string | null | undefined): string | null {
  if (!id) return null;
  return db.get(`SELECT 1 FROM ${table} WHERE id = ?`, [id]) ? id : null;
}

/**
 * Insert one notification (idempotent on dedupe_key). Must run inside the caller's transaction for
 * event-originated rows. A missing/invalid address creates a SUPPRESSED row (nothing is sent).
 * Returns the row id when inserted, null when it already existed.
 */
export function createNotification(n: NewNotification): string | null {
  const address = n.recipientAddress?.trim().toLowerCase() ?? '';
  const valid = isValidAddress(address);
  const hash = valid ? blindIndex(address) : 'invalid';
  const prefix = n.dedupePrefix ?? `${n.eventId ?? 'job'}:${n.templateKey}`;
  const dedupeKey = `${prefix}:${valid ? hash : `invalid:${n.recipientUserId ?? n.recipientRole ?? 'candidate'}`}`;
  const id = randomUUID();
  const now = clock.nowIso();
  const res = db.run(
    `INSERT INTO notifications (id, event_id, channel, template_key, recipient_user_id, recipient_role, recipient_email_enc,
       recipient_email_hash, candidate_id, round_id, entity_type, entity_id, variables, attachments, dedupe_key, status,
       last_error, created_at, updated_at)
     VALUES (?, ?, 'EMAIL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(dedupe_key) DO NOTHING`,
    [
      id,
      n.eventId ?? null,
      n.templateKey,
      existsRow('users', n.recipientUserId),
      n.recipientRole ?? null,
      encryptField(address || '(missing)'),
      valid ? hash : null,
      existsRow('candidates', n.candidateId),
      existsRow('interview_rounds', n.roundId),
      n.entityType ?? null,
      n.entityId ?? null,
      JSON.stringify(n.variables),
      n.attachments ? JSON.stringify(n.attachments) : null,
      dedupeKey,
      valid ? 'PENDING' : 'SUPPRESSED',
      valid ? null : 'INVALID_RECIPIENT',
      n.createdAt ?? now,
      now,
    ],
  );
  if (res.changes === 0) return null;
  if (!valid) {
    audit.log({
      action: 'NOTIFICATION_SUPPRESSED',
      entityType: 'Notification',
      entityId: id,
      actorType: 'SYSTEM',
      candidateId: existsRow('candidates', n.candidateId),
      details: { templateKey: n.templateKey, reason: 'INVALID_RECIPIENT', eventId: n.eventId ?? null },
    });
  }
  return id;
}

// ───────── sending ─────────

function senderIdentity(): { address: string; name: string; replyTo: string | null } {
  const s = getSettings();
  let address = s.emailSenderAddress?.trim() || '';
  let name = s.emailSenderName || 'Campus Interviews';
  if (!address && config.email.defaultFrom) {
    const m = /^\s*(?:"?([^"<]*)"?\s*)?<([^>]+)>\s*$/.exec(config.email.defaultFrom);
    if (m) {
      address = m[2].trim();
      if (m[1]?.trim() && !s.emailSenderName) name = m[1].trim();
    } else address = config.email.defaultFrom.trim();
  }
  if (!address) address = `no-reply@${appDomain(config.appBaseUrl)}`;
  return { address, name, replyTo: s.emailReplyTo?.trim() || null };
}

const DUE_SQL = `((status IN ('PENDING','FAILED') AND (next_attempt_at IS NULL OR next_attempt_at <= :now))
                  OR (status = 'SENDING' AND locked_until IS NOT NULL AND locked_until <= :now))`;

export interface SenderCounts {
  scanned: number;
  sent: number;
  failed: number;
  dead: number;
  suppressed: number;
  deferred: number;
}

export interface SenderOptions {
  limit?: number;
  /** Jitter source (tests pass () => 0.5 for exactly the base delay). */
  random?: () => number;
  /** Lease for a claimed row. */
  leaseMs?: number;
}

function markSuppressed(row: NotificationRow, reason: string, nowIso: string): void {
  db.transaction(() => {
    const r = db.run(`UPDATE notifications SET status = 'SUPPRESSED', last_error = ?, locked_until = NULL, updated_at = ? WHERE id = ? AND status <> 'SENT'`, [
      reason,
      nowIso,
      row.id,
    ]);
    if (r.changes > 0) {
      audit.log({
        action: 'NOTIFICATION_SUPPRESSED',
        entityType: 'Notification',
        entityId: row.id,
        actorType: 'SYSTEM',
        candidateId: row.candidate_id,
        details: { templateKey: row.template_key, reason, eventId: row.event_id },
      });
    }
  });
}

/** An older row for the same (round, recipient) is still waiting → keep order (§9.4). */
function blockedByOlder(row: NotificationRow): boolean {
  if (!row.round_id || !row.recipient_email_hash) return false;
  return !!db.get(
    `SELECT 1 FROM notifications o
      WHERE o.round_id = ? AND o.recipient_email_hash = ? AND o.id <> ?
        AND o.status IN ('PENDING','FAILED','SENDING')
        AND (o.created_at < ? OR (o.created_at = ? AND o.rowid < (SELECT rowid FROM notifications WHERE id = ?)))`,
    [row.round_id, row.recipient_email_hash, row.id, row.created_at, row.created_at, row.id],
  );
}

/** Booked/rescheduled email whose round has since been cancelled, with a cancellation queued (§9.4). */
function isStale(row: NotificationRow): boolean {
  if (!row.round_id || !/^ROUND_(BOOKED|RESCHEDULED)_/.test(row.template_key)) return false;
  const round = db.get<{ status: string }>('SELECT status FROM interview_rounds WHERE id = ?', [row.round_id]);
  if (round?.status !== 'CANCELLED') return false;
  return !!db.get(
    `SELECT 1 FROM notifications WHERE round_id = ? AND recipient_email_hash IS ? AND template_key LIKE 'ROUND_CANCELLED_%'
       AND status NOT IN ('SUPPRESSED','DEAD') AND (created_at > ? OR (created_at = ? AND rowid > (SELECT rowid FROM notifications WHERE id = ?)))`,
    [row.round_id, row.recipient_email_hash, row.created_at, row.created_at, row.id],
  );
}

/** Send every due notification once. Pure apart from DB + sender side effects; `now` drives all timing. */
export async function runNotificationSender(now: Date = clock.now(), opts: SenderOptions = {}): Promise<SenderCounts> {
  const counts: SenderCounts = { scanned: 0, sent: 0, failed: 0, dead: 0, suppressed: 0, deferred: 0 };
  const nowIso = now.toISOString();
  const settings = getSettings();
  const maxAttempts = Math.max(1, settings.notificationMaxAttempts);
  const leaseMs = opts.leaseMs ?? 120_000;
  const rows = db.all<NotificationRow>(
    `SELECT * FROM notifications WHERE channel = 'EMAIL' AND ${DUE_SQL} ORDER BY created_at, rowid LIMIT :limit`,
    { now: nowIso, limit: opts.limit ?? 50 },
  );
  const identity = rows.length ? senderIdentity() : null;
  const sender = rows.length ? getEmailSender() : null;

  for (const row of rows) {
    counts.scanned++;
    if (isStale(row)) {
      markSuppressed(row, 'STALE_ROUND_CANCELLED', nowIso);
      counts.suppressed++;
      continue;
    }
    if (blockedByOlder(row)) {
      counts.deferred++;
      continue;
    }
    const claim = db.run(
      `UPDATE notifications SET status = 'SENDING', locked_until = :lease, updated_at = :now WHERE id = :id AND ${DUE_SQL}`,
      { lease: new Date(now.getTime() + leaseMs).toISOString(), now: nowIso, id: row.id },
    );
    if (claim.changes === 0) continue; // another worker took it

    const address = decryptField(row.recipient_email_enc);
    if (!isValidAddress(address)) {
      markSuppressed(row, 'INVALID_RECIPIENT', nowIso);
      counts.suppressed++;
      continue;
    }
    const attempt = row.attempts + 1;
    try {
      const vars = parseJson<TemplateVars>(row.variables, {});
      const rendered = renderTemplate(row.template_key, vars, { senderName: identity!.name, replyTo: identity!.replyTo });
      const att = parseJson<NotificationAttachments | null>(row.attachments, null);
      const attachments: EmailAttachment[] = [];
      if (att?.ics) {
        const { attendeeName, ...spec } = att.ics;
        attachments.push({
          filename: spec.method === 'CANCEL' ? 'cancel.ics' : 'invite.ics',
          contentType: `text/calendar; method=${spec.method}; charset=UTF-8`,
          content: buildIcs(spec, { organizer: { address: identity!.address, name: identity!.name }, attendee: { address, name: attendeeName }, now }),
        });
      }
      const result = await sender!.send({
        idempotencyKey: row.id,
        from: { address: identity!.address, name: identity!.name },
        replyTo: identity!.replyTo,
        to: [address],
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        attachments,
      });
      db.transaction(() => {
        db.run(
          `UPDATE notifications SET status = 'SENT', attempts = ?, sent_at = ?, provider_message_id = ?, locked_until = NULL,
             last_error = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ?`,
          [attempt, nowIso, result.providerMessageId, nowIso, row.id],
        );
        audit.log({
          action: 'NOTIFICATION_SENT',
          entityType: 'Notification',
          entityId: row.id,
          actorType: 'SYSTEM',
          candidateId: row.candidate_id,
          details: { templateKey: row.template_key, recipient: maskAddress(address), eventId: row.event_id, attempts: attempt },
        });
      });
      counts.sent++;
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      const permanent = err instanceof PermanentError;
      if (permanent || attempt >= maxAttempts) {
        db.transaction(() => {
          db.run(`UPDATE notifications SET status = 'DEAD', attempts = ?, last_error = ?, locked_until = NULL, next_attempt_at = NULL, updated_at = ? WHERE id = ?`, [
            attempt,
            message,
            nowIso,
            row.id,
          ]);
          audit.log({
            action: 'NOTIFICATION_DEAD',
            entityType: 'Notification',
            entityId: row.id,
            actorType: 'SYSTEM',
            candidateId: row.candidate_id,
            details: { templateKey: row.template_key, lastError: message, attempts: attempt, permanent },
          });
        });
        counts.dead++;
      } else {
        const next = new Date(now.getTime() + backoffMs(attempt, opts.random)).toISOString();
        db.run(`UPDATE notifications SET status = 'FAILED', attempts = ?, last_error = ?, next_attempt_at = ?, locked_until = NULL, updated_at = ? WHERE id = ?`, [
          attempt,
          message,
          next,
          nowIso,
          row.id,
        ]);
        counts.failed++;
      }
      logger.warn('email send failed', { notificationId: row.id, template: row.template_key, attempt, permanent, error: message });
    }
  }
  return counts;
}
