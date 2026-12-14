// Typed domain events (spec 06 §4 is authoritative for envelope + payloads; snake_case payloads).
// Producers: M3 (round.*), M4 (round.completed/no_show/outcome_corrected, round.cancelled AUTO_AFTER_FAIL),
// M0 recompute (candidate.*), M5 (gate.*, visit.checked_out). Consumers: M6 (emails, alerts), M7.
// Module agents may APPEND event types / optional payload fields. Never remove or rename fields.

import type {
  CheckoutType,
  CompletionReason,
  RejectionReasonCode,
  Role,
  RoundResult,
  RoundStatus,
} from '../../../shared/enums';

export interface SlotRef {
  slot_id: string;
  interviewer_user_id: string;
  interviewer_name: string;
  interviewer_email: string;
  start_at: string;
  end_at: string;
}

/** Candidate snapshot. `email` is decrypted plaintext (needed for the email) — never log or audit it. */
export interface CandidateRef {
  candidate_id: string;
  name: string;
  email: string;
  position: string;
}

export interface ActorRef {
  id: string;
  name: string;
  role: Role;
}

interface RoundEventBase {
  round_id: string;
  round_number: number;
  candidate: CandidateRef;
  /** M3 extras (spec 03 §8.1). */
  actor?: ActorRef;
  candidate_on_campus?: boolean;
}

export interface DomainEventPayloads {
  'round.booked': RoundEventBase & { slot: SlotRef };
  'round.rescheduled': RoundEventBase & {
    old_slot: SlotRef;
    new_slot: SlotRef;
    reason?: string | null;
  };
  'round.cancelled': RoundEventBase & {
    slot: SlotRef;
    /** Free text, or 'AUTO_AFTER_FAIL' when M4 cancels remaining rounds after a FAIL (only the interviewer is emailed). */
    reason?: string | null;
    cancel_reason_code?: 'HR_CANCELLED' | 'SLOT_CASCADE' | 'AUTO_AFTER_FAIL';
    triggering_round_id?: string;
  };
  'round.completed': {
    round_id: string;
    candidate_id: string;
    interviewer_id: string;
    result: RoundResult | null;
    at: string;
  };
  'round.no_show': { round_id: string; candidate_id: string; interviewer_id: string; at: string };
  'round.outcome_corrected': {
    round_id: string;
    candidate_id: string;
    before: { status: RoundStatus; result: RoundResult | null };
    after: { status: RoundStatus; result: RoundResult | null };
    reason: string;
  };
  'candidate.interview_completed': {
    candidate_id: string;
    completed_at: string;
    completion_reason: CompletionReason;
    last_round_id: string | null;
  };
  'candidate.interview_reopened': { candidate_id: string; at: string; previous_completed_at: string | null };
  'gate.rejected': {
    verification_id: string;
    candidate: CandidateRef;
    guard_user_id: string;
    guard_name: string;
    reason: string;
    reason_code: RejectionReasonCode;
    rejected_at: string;
    position?: string;
    next_round?: { round_id: string; round_number: number; start_at: string; interviewer_name: string } | null;
    rounds_today?: Array<{ round_number: number; start_at: string; interviewer_id: string }>;
  };
  'gate.checked_in': {
    campus_visit_id: string;
    verification_id: string;
    candidate_id: string;
    guard_user_id: string;
    checked_in_at: string;
  };
  'visit.checked_out': {
    campus_visit_id: string;
    candidate_id: string;
    checked_out_at: string;
    guard_user_id: string;
    checkout_type: CheckoutType;
  };
}

export type DomainEventType = keyof DomainEventPayloads;

export const DOMAIN_EVENT_TYPES: DomainEventType[] = [
  'round.booked',
  'round.rescheduled',
  'round.cancelled',
  'round.completed',
  'round.no_show',
  'round.outcome_corrected',
  'candidate.interview_completed',
  'candidate.interview_reopened',
  'gate.rejected',
  'gate.checked_in',
  'visit.checked_out',
];

/** Envelope delivered to subscribers (spec 06 §4). */
export interface DomainEvent<T extends DomainEventType = DomainEventType> {
  event_id: string;
  type: T;
  schema_version: number;
  occurred_at: string;
  actor_user_id: string | null;
  payload: DomainEventPayloads[T];
}
