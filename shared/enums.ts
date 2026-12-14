// Shared enums (server + client). Values are stored as upper-snake strings in the DB
// and validated there with CHECK constraints (see server/db/migrations/0001_core.sql).
// Adding a value: append it here AND add a migration in your module's number range
// that relaxes the CHECK (SQLite needs a table rebuild — prefer asking the orchestrator).

export const ROLES = ['ADMIN', 'HR', 'INTERVIEWER', 'SECURITY'] as const;
export type Role = (typeof ROLES)[number];

export const SLOT_STATUSES = ['FREE', 'BOOKED', 'CANCELLED'] as const;
export type SlotStatus = (typeof SLOT_STATUSES)[number];

export const ROUND_STATUSES = ['SCHEDULED', 'COMPLETED', 'NO_SHOW', 'CANCELLED'] as const;
export type RoundStatus = (typeof ROUND_STATUSES)[number];

export const ROUND_RESULTS = ['PASS', 'FAIL', 'HOLD'] as const;
export type RoundResult = (typeof ROUND_RESULTS)[number];

/** Why a round was cancelled (InterviewRound.cancel_reason_code). Free-text reason is in cancel_reason. */
export const ROUND_CANCEL_CODES = ['HR_CANCELLED', 'SLOT_CASCADE', 'AUTO_AFTER_FAIL'] as const;
export type RoundCancelCode = (typeof ROUND_CANCEL_CODES)[number];

export const VERIFICATION_DECISIONS = ['APPROVED', 'REJECTED'] as const;
export type VerificationDecision = (typeof VERIFICATION_DECISIONS)[number];

export const REJECTION_REASON_CODES = [
  'FACE_MISMATCH',
  'ID_DETAILS_MISMATCH',
  'NO_ID_PRESENTED',
  'ID_DAMAGED_OR_SUSPECT',
  'NOT_SCHEDULED',
  'OTHER',
] as const;
export type RejectionReasonCode = (typeof REJECTION_REASON_CODES)[number];

export const CHECKOUT_TYPES = ['NORMAL', 'EARLY'] as const;
export type CheckoutType = (typeof CHECKOUT_TYPES)[number];

export const ID_DOCUMENT_TYPES = ['AADHAAR', 'PAN', 'PASSPORT', 'DRIVING_LICENCE', 'VOTER_ID', 'OTHER'] as const;
export type IdDocumentType = (typeof ID_DOCUMENT_TYPES)[number];

export const CANDIDATE_STATES = [
  'UNSCHEDULED',
  'SCHEDULED',
  'CHECKED_IN',
  'INTERVIEW_COMPLETE',
  'CHECKED_OUT',
  'REJECTED_AT_GATE',
] as const;
export type CandidateState = (typeof CANDIDATE_STATES)[number];

export const COMPLETION_REASONS = ['LAST_ROUND_DONE', 'REJECTED_MIDWAY'] as const;
export type CompletionReason = (typeof COMPLETION_REASONS)[number];

export const FILE_KINDS = ['REGISTERED_PHOTO', 'REGISTERED_ID_DOCUMENT', 'GATE_LIVE_PHOTO', 'GATE_ID_PHOTO'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const PURGE_REASONS = ['RETENTION', 'SUPERSEDED', 'UNATTACHED', 'CONSENT_WITHDRAWN'] as const;
export type PurgeReason = (typeof PURGE_REASONS)[number];

export const CONSENT_SCOPES = ['PHOTO_AND_ID', 'PHOTO', 'ID_DOCUMENT'] as const;
export type ConsentScope = (typeof CONSENT_SCOPES)[number];

/** Union of the methods named in spec 00 and spec 03. M3 uses WRITTEN / EMAIL / VERBAL. */
export const CONSENT_METHODS = [
  'WRITTEN',
  'EMAIL',
  'VERBAL',
  'HR_CONFIRMED_VERBAL',
  'CANDIDATE_SIGNED_PAPER',
  'CANDIDATE_SIGNED_DIGITAL',
] as const;
export type ConsentMethod = (typeof CONSENT_METHODS)[number];

export const NOTIFICATION_CHANNELS = ['EMAIL', 'IN_APP', 'SMS'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const NOTIFICATION_STATUSES = ['PENDING', 'SENDING', 'SENT', 'FAILED', 'DEAD', 'SUPPRESSED', 'SKIPPED'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

export const DOMAIN_EVENT_STATUSES = ['PENDING', 'DISPATCHED', 'FAILED'] as const;
export type DomainEventStatus = (typeof DOMAIN_EVENT_STATUSES)[number];

export const ALERT_TYPES = ['OVERSTAY'] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

export const JOB_RUN_STATUSES = ['RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED'] as const;
export type JobRunStatus = (typeof JOB_RUN_STATUSES)[number];

export const ACTOR_TYPES = ['USER', 'SYSTEM'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

/** Landing page per role (spec 01 §5, spec 07 §7.2). */
export const LANDING_PATHS: Record<Role, string> = {
  ADMIN: '/admin',
  HR: '/hr',
  INTERVIEWER: '/interviewer',
  SECURITY: '/security',
};
