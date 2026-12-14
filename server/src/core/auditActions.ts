// Audit action catalogue (spec 00 §7.3 plus the actions named in specs 01–07).
// audit.log() rejects any action not listed here (programming error).
// Module agents: you MAY append actions your spec needs (keep the group comments). Never remove one.
// Where two specs name the same thing differently, both names are accepted; the first one listed is preferred.

export const AUDIT_ACTIONS = {
  // ── M1 auth & users
  AUTH_LOGIN_SUCCEEDED: 'Logged in',
  AUTH_LOGIN_SUCCESS: 'Logged in', // alias used by spec 01
  AUTH_LOGIN_FAILED: 'Login failed',
  AUTH_ACCOUNT_LOCKED: 'Account locked',
  AUTH_LOGOUT: 'Logged out',
  AUTH_PASSWORD_CHANGED: 'Password changed',
  AUTH_ACCESS_DENIED: 'Access denied',
  USER_CREATED: 'User created',
  USER_UPDATED: 'User updated',
  USER_ROLE_CHANGED: 'User role changed',
  USER_DEACTIVATED: 'User deactivated',
  USER_REACTIVATED: 'User reactivated',
  USER_PASSWORD_RESET: 'User password reset',
  USER_UNLOCKED: 'User unlocked',
  SETTINGS_UPDATED: 'Settings updated',

  // ── M2 slots
  SLOT_CREATED: 'Slot created',
  SLOT_UPDATED: 'Slot updated',
  SLOT_CANCELLED: 'Slot cancelled',
  SLOT_BOOKED: 'Slot booked',
  SLOT_RELEASED: 'Slot released',
  SLOT_FREED: 'Slot freed',

  // ── M3 candidates & scheduling
  CANDIDATE_CREATED: 'Candidate created',
  CANDIDATE_UPDATED: 'Candidate updated',
  CANDIDATE_PHOTO_REPLACED: 'Candidate photo replaced',
  CANDIDATE_ID_DOCUMENT_REPLACED: 'Candidate ID document replaced',
  CANDIDATE_FILE_ATTACHED: 'Candidate file attached',
  CANDIDATE_FILE_ACCESSED: 'Candidate file accessed',
  CANDIDATE_MARKED_COMPLETE_BY_CANCEL: 'Candidate marked complete by cancel',
  CONSENT_RECORDED: 'Consent recorded',
  CONSENT_WITHDRAWN: 'Consent withdrawn',
  ROUND_BOOKED: 'Round booked',
  ROUND_RESCHEDULED: 'Round rescheduled',
  ROUND_CANCELLED: 'Round cancelled',

  // ── M4 interviewer workflow
  ROUND_COMPLETED: 'Round completed',
  ROUND_NO_SHOW: 'Round marked no-show',
  ROUND_AUTO_CANCELLED: 'Round auto-cancelled after FAIL',
  ROUND_OUTCOME_CORRECTED: 'Round outcome corrected',
  ROUND_FEEDBACK_EDITED: 'Round feedback edited',

  // ── M0 derived state (written by recomputeCandidateState)
  CANDIDATE_INTERVIEW_COMPLETED: 'Candidate interview complete',
  CANDIDATE_INTERVIEW_REOPENED: 'Candidate interview reopened',

  // ── M5 security desk
  VERIFICATION_APPROVED: 'Gate verification approved',
  VERIFICATION_REJECTED: 'Gate verification rejected',
  CHECK_IN: 'Checked in',
  CAMPUS_CHECKED_IN: 'Checked in', // alias used by spec 00
  CHECK_OUT: 'Checked out',
  CAMPUS_CHECKED_OUT: 'Checked out', // alias used by spec 00
  REGISTERED_FILES_VIEWED: 'Registered files viewed',

  // ── M0 file service
  FILE_UPLOADED: 'File uploaded',
  FILE_LINK_ISSUED: 'File link issued',
  FILE_ACCESS_DENIED: 'File access denied',

  // ── M6 notifications & jobs
  NOTIFICATION_SENT: 'Notification sent',
  NOTIFICATION_FAILED: 'Notification failed',
  NOTIFICATION_DEAD: 'Notification gave up',
  NOTIFICATION_SUPPRESSED: 'Notification suppressed',
  EVENT_DISPATCH_FAILED: 'Event dispatch failed',
  OVERSTAY_ALERT_RAISED: 'Overstay alert raised',
  OVERSTAY_ALERT_ACKNOWLEDGED: 'Overstay alert acknowledged',
  ALERT_ACKNOWLEDGED: 'Alert acknowledged',
  ALERT_RESOLVED: 'Alert resolved',
  FILES_PURGED: 'Files purged (retention)',
  RETENTION_FILE_PURGED: 'File purged (retention)',
  RETENTION_PURGE_RUN: 'Retention purge run',
  PURGE_FILE_FAILED: 'File purge failed',
  JOB_RUN_FAILED: 'Job run failed',

  // ── M7 dashboards & audit
  AUDIT_LOG_EXPORTED: 'Audit log exported',

  // ── Dev tooling
  DEV_CLOCK_CHANGED: 'Dev clock changed',
} as const satisfies Record<string, string>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

export function isAuditAction(v: string): v is AuditAction {
  return Object.prototype.hasOwnProperty.call(AUDIT_ACTIONS, v);
}

/** Entity types used in audit_log.entity_type (free text is allowed, but prefer these). */
export const AUDIT_ENTITY_TYPES = [
  'User',
  'Session',
  'Settings',
  'Candidate',
  'Consent',
  'Slot',
  'InterviewRound',
  'Verification',
  'CampusVisit',
  'StoredFile',
  'Notification',
  'DomainEvent',
  'InAppAlert',
  'Job',
  'JobRun',
  'AuditLog',
] as const;
export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];
