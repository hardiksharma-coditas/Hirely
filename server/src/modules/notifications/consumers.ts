// Domain event consumer (spec 06 §4). Turns events into Notification rows (and resolves alerts),
// idempotently: the processed_events row is inserted in the SAME transaction as the rows it creates.
// Sending happens later in the sender worker (runNotificationSender).

import type { CandidateRef, DomainEvent, DomainEventType, SlotRef } from '../../core';
import { audit, clock, config, db, decryptField, events, getSettings, logger } from '../../core';
import { formatDate, formatRange, formatTime, zoneLabel } from './email/format';
import { appDomain, type IcsSpec } from './email/ics';
import type { TemplateVars } from './email/templates';
import { createNotification, type NotificationAttachments } from './outbox';
import { hrRejectionRecipients } from './recipients';

export const CONSUMER = 'notifications';

const HANDLED: DomainEventType[] = ['round.booked', 'round.rescheduled', 'round.cancelled', 'gate.rejected', 'visit.checked_out'];

let afterCreate: (() => void) | null = null;
/** Hook run after a transaction that created notifications (the scheduler uses it to send promptly). */
export function setAfterNotificationsCreated(fn: (() => void) | null): void {
  afterCreate = fn;
}

function baseUrl(): string {
  return config.appBaseUrl.replace(/\/+$/, '');
}

function slotVars(slot: Pick<SlotRef, 'start_at' | 'end_at'>, tz: string, prefix = ''): TemplateVars {
  return {
    [`${prefix}date`]: formatDate(slot.start_at, tz),
    [`${prefix}start_time`]: formatTime(slot.start_at, tz),
    [`${prefix}end_time`]: formatTime(slot.end_at, tz),
    [`${prefix}start_at`]: slot.start_at,
    [`${prefix}end_at`]: slot.end_at,
  };
}

function candidateAddress(c: CandidateRef): string | null {
  if (c.email) return c.email;
  const row = db.get<{ email_enc: string }>('SELECT email_enc FROM candidates WHERE id = ?', [c.candidate_id]);
  return row ? decryptField(row.email_enc) : null;
}

function interviewerAddress(slot: SlotRef): string | null {
  if (slot.interviewer_email) return slot.interviewer_email;
  return db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [slot.interviewer_user_id])?.email ?? null;
}

/** Current calendar SEQUENCE for a round, optionally incremented first (reschedule / cancel). */
function calendarSequence(roundId: string, bump: boolean): number {
  const row = db.get<{ calendar_sequence: number }>('SELECT calendar_sequence FROM interview_rounds WHERE id = ?', [roundId]);
  if (!row) return bump ? 1 : 0;
  if (!bump) return row.calendar_sequence;
  db.run('UPDATE interview_rounds SET calendar_sequence = calendar_sequence + 1 WHERE id = ?', [roundId]);
  return row.calendar_sequence + 1;
}

function icsFor(
  enabled: boolean,
  method: 'REQUEST' | 'CANCEL',
  roundId: string,
  sequence: number,
  candidate: CandidateRef,
  roundNumber: number,
  slot: SlotRef,
  campusName: string,
  attendeeName: string,
): NotificationAttachments | null {
  if (!enabled) return null;
  const ics: IcsSpec & { attendeeName?: string } = {
    method,
    uid: `round-${roundId}@${appDomain(config.appBaseUrl)}`,
    sequence,
    startAt: slot.start_at,
    endAt: slot.end_at,
    summary: `Interview – ${candidate.position} (Round ${roundNumber})`,
    location: campusName,
    attendeeName,
  };
  return { ics };
}

function handleRound(evt: DomainEvent<'round.booked' | 'round.rescheduled' | 'round.cancelled'>): number {
  const s = getSettings();
  const tz = s.campusTimezone;
  const p = evt.payload;
  const common: TemplateVars = {
    candidate_name: p.candidate.name,
    position: p.candidate.position,
    round_number: p.round_number,
    timezone: zoneLabel(tz),
    campus_name: s.campusName,
    sender_name: s.emailSenderName,
  };
  const base = { eventId: evt.event_id, candidateId: p.candidate.candidate_id, roundId: p.round_id, createdAt: evt.occurred_at, entityType: 'InterviewRound', entityId: p.round_id };
  const created: Array<string | null> = [];
  const candAddr = candidateAddress(p.candidate);
  const interviewerLink = `${baseUrl()}/interviewer`;

  if (evt.type === 'round.booked') {
    const { slot } = (evt as DomainEvent<'round.booked'>).payload;
    const seq = calendarSequence(p.round_id, false);
    const vars = { ...common, ...slotVars(slot, tz), interviewer_name: slot.interviewer_name };
    created.push(
      createNotification({
        ...base,
        templateKey: 'ROUND_BOOKED_CANDIDATE',
        recipientAddress: candAddr,
        variables: { ...vars, app_link: '' },
        attachments: icsFor(s.attachIcs, 'REQUEST', p.round_id, seq, p.candidate, p.round_number, slot, s.campusName, p.candidate.name),
      }),
      createNotification({
        ...base,
        templateKey: 'ROUND_BOOKED_INTERVIEWER',
        recipientAddress: interviewerAddress(slot),
        recipientUserId: slot.interviewer_user_id,
        recipientRole: 'INTERVIEWER',
        variables: { ...vars, app_link: interviewerLink },
        attachments: icsFor(s.attachIcs, 'REQUEST', p.round_id, seq, p.candidate, p.round_number, slot, s.campusName, slot.interviewer_name),
      }),
    );
  } else if (evt.type === 'round.rescheduled') {
    const rp = (evt as DomainEvent<'round.rescheduled'>).payload as DomainEvent<'round.rescheduled'>['payload'] & {
      old_interviewer?: { id: string; name: string; email: string } | null;
    };
    const { new_slot, reason } = rp;
    // M3 also sends old_interviewer when the interviewer changes; prefer it if old_slot is incomplete.
    const oi = rp.old_interviewer;
    const old_slot: SlotRef = oi
      ? { ...rp.old_slot, interviewer_user_id: oi.id || rp.old_slot.interviewer_user_id, interviewer_name: oi.name || rp.old_slot.interviewer_name, interviewer_email: oi.email || rp.old_slot.interviewer_email }
      : rp.old_slot;
    const seq = calendarSequence(p.round_id, true);
    const vars = { ...common, ...slotVars(new_slot, tz), ...slotVars(old_slot, tz, 'old_'), reason: reason ?? null };
    created.push(
      createNotification({
        ...base,
        templateKey: 'ROUND_RESCHEDULED_CANDIDATE',
        recipientAddress: candAddr,
        variables: { ...vars, interviewer_name: new_slot.interviewer_name, app_link: '' },
        attachments: icsFor(s.attachIcs, 'REQUEST', p.round_id, seq, p.candidate, p.round_number, new_slot, s.campusName, p.candidate.name),
      }),
    );
    if (old_slot.interviewer_user_id === new_slot.interviewer_user_id) {
      created.push(
        createNotification({
          ...base,
          templateKey: 'ROUND_RESCHEDULED_INTERVIEWER',
          recipientAddress: interviewerAddress(new_slot),
          recipientUserId: new_slot.interviewer_user_id,
          recipientRole: 'INTERVIEWER',
          variables: { ...vars, interviewer_name: new_slot.interviewer_name, app_link: interviewerLink },
          attachments: icsFor(s.attachIcs, 'REQUEST', p.round_id, seq, p.candidate, p.round_number, new_slot, s.campusName, new_slot.interviewer_name),
        }),
      );
    } else {
      created.push(
        createNotification({
          ...base,
          templateKey: 'ROUND_CANCELLED_INTERVIEWER',
          recipientAddress: interviewerAddress(old_slot),
          recipientUserId: old_slot.interviewer_user_id,
          recipientRole: 'INTERVIEWER',
          variables: { ...common, ...slotVars(old_slot, tz), interviewer_name: old_slot.interviewer_name, reason: 'The interview was moved to another interviewer.' },
          attachments: icsFor(s.attachIcs, 'CANCEL', p.round_id, seq, p.candidate, p.round_number, old_slot, s.campusName, old_slot.interviewer_name),
        }),
        createNotification({
          ...base,
          templateKey: 'ROUND_BOOKED_INTERVIEWER',
          recipientAddress: interviewerAddress(new_slot),
          recipientUserId: new_slot.interviewer_user_id,
          recipientRole: 'INTERVIEWER',
          variables: { ...common, ...slotVars(new_slot, tz), interviewer_name: new_slot.interviewer_name, app_link: interviewerLink },
          attachments: icsFor(s.attachIcs, 'REQUEST', p.round_id, seq, p.candidate, p.round_number, new_slot, s.campusName, new_slot.interviewer_name),
        }),
      );
    }
  } else {
    const { slot, reason, cancel_reason_code } = (evt as DomainEvent<'round.cancelled'>).payload;
    const autoAfterFail = reason === 'AUTO_AFTER_FAIL' || cancel_reason_code === 'AUTO_AFTER_FAIL';
    const seq = calendarSequence(p.round_id, true);
    const shownReason = autoAfterFail ? 'Remaining rounds were cancelled after an earlier round outcome.' : (reason ?? null);
    const vars = { ...common, ...slotVars(slot, tz), interviewer_name: slot.interviewer_name, reason: shownReason };
    // D4 / OQ-16: AUTO_AFTER_FAIL cancellations are never emailed to the candidate.
    if (!autoAfterFail) {
      created.push(
        createNotification({
          ...base,
          templateKey: 'ROUND_CANCELLED_CANDIDATE',
          recipientAddress: candAddr,
          variables: vars,
          attachments: icsFor(s.attachIcs, 'CANCEL', p.round_id, seq, p.candidate, p.round_number, slot, s.campusName, p.candidate.name),
        }),
      );
    }
    created.push(
      createNotification({
        ...base,
        templateKey: 'ROUND_CANCELLED_INTERVIEWER',
        recipientAddress: interviewerAddress(slot),
        recipientUserId: slot.interviewer_user_id,
        recipientRole: 'INTERVIEWER',
        variables: vars,
        attachments: icsFor(s.attachIcs, 'CANCEL', p.round_id, seq, p.candidate, p.round_number, slot, s.campusName, slot.interviewer_name),
      }),
    );
  }
  return created.filter(Boolean).length;
}

function handleGateRejected(evt: DomainEvent<'gate.rejected'>): number {
  const s = getSettings();
  const tz = s.campusTimezone;
  const p = evt.payload;
  const nr = p.next_round;
  const vars: TemplateVars = {
    candidate_name: p.candidate.name,
    position: p.candidate.position || p.position || '',
    guard_name: p.guard_name,
    reason: p.reason,
    reason_code: p.reason_code,
    rejected_time: `${formatDate(p.rejected_at, tz)}, ${formatTime(p.rejected_at, tz)} ${zoneLabel(tz)}`,
    next_round: nr ? `Round ${nr.round_number} on ${formatDate(nr.start_at, tz)} at ${formatTime(nr.start_at, tz)} ${zoneLabel(tz)} with ${nr.interviewer_name}` : null,
    app_link: `${baseUrl()}/candidates/${p.candidate.candidate_id}`,
    sender_name: s.emailSenderName,
  };
  let n = 0;
  for (const r of hrRejectionRecipients(p.candidate.candidate_id)) {
    const id = createNotification({
      eventId: evt.event_id,
      templateKey: 'GATE_REJECTED_HR',
      recipientAddress: r.address,
      recipientUserId: r.userId,
      recipientRole: 'HR',
      candidateId: p.candidate.candidate_id,
      entityType: 'Verification',
      entityId: p.verification_id,
      variables: vars,
      createdAt: evt.occurred_at,
    });
    if (id) n++;
  }
  return n;
}

function handleCheckedOut(evt: DomainEvent<'visit.checked_out'>): void {
  const p = evt.payload;
  resolveAlertsForVisit(p.campus_visit_id, p.checked_out_at || clock.nowIso());
}

/** Resolve open OVERSTAY alerts of a visit (check-out). Returns how many were resolved. */
export function resolveAlertsForVisit(visitId: string, at: string): number {
  const open = db.all<{ id: string; candidate_id: string | null }>(
    `SELECT id, candidate_id FROM in_app_alerts WHERE campus_visit_id = ? AND resolved_at IS NULL`,
    [visitId],
  );
  for (const a of open) {
    db.run(`UPDATE in_app_alerts SET resolved_at = ?, resolved_reason = 'CHECKED_OUT' WHERE id = ? AND resolved_at IS NULL`, [at, a.id]);
    audit.log({
      action: 'ALERT_RESOLVED',
      entityType: 'InAppAlert',
      entityId: a.id,
      actorType: 'SYSTEM',
      candidateId: a.candidate_id,
      details: { reason: 'CHECKED_OUT', campusVisitId: visitId },
    });
  }
  return open.length;
}

/** Process one event (idempotent on event_id). Exported for tests and for manual re-dispatch. */
export function handleDomainEvent(evt: DomainEvent): void {
  if (!HANDLED.includes(evt.type)) {
    if (evt.type === 'candidate.interview_completed') logger.debug('candidate interview completed', { eventId: evt.event_id });
    return;
  }
  let created = 0;
  db.transaction(() => {
    const ins = db.run(`INSERT INTO processed_events (consumer, event_id, processed_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`, [
      CONSUMER,
      evt.event_id,
      clock.nowIso(),
    ]);
    if (ins.changes === 0) return; // already handled
    switch (evt.type) {
      case 'round.booked':
      case 'round.rescheduled':
      case 'round.cancelled':
        created = handleRound(evt as DomainEvent<'round.booked' | 'round.rescheduled' | 'round.cancelled'>);
        break;
      case 'gate.rejected':
        created = handleGateRejected(evt as DomainEvent<'gate.rejected'>);
        break;
      case 'visit.checked_out':
        handleCheckedOut(evt as DomainEvent<'visit.checked_out'>);
        break;
      default:
        break;
    }
  });
  if (created > 0 && afterCreate) afterCreate();
}

let unsubscribe: (() => void) | null = null;

/**
 * Subscribe the consumer to every event type ('*'), so every outbox row gets DISPATCHED (types M6
 * ignores included) and dispatchPending() never re-delivers them forever. Safe to call repeatedly.
 */
export function registerConsumers(): void {
  unsubscribe?.();
  unsubscribe = events.on('*', (evt) => handleDomainEvent(evt), CONSUMER);
}
