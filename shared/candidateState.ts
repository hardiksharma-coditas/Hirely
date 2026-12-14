// Derived candidate state — the ONE implementation of the rules (spec 00 §4, spec 04 §6.3).
// Pure: no DB, no clock. The server wraps it in recomputeCandidateState() (core/candidateState.ts),
// which loads the rows, caches the result on the candidate and writes audit + events.

import type {
  CandidateState,
  CompletionReason,
  RoundResult,
  RoundStatus,
  VerificationDecision,
} from './enums';
import { campusDate } from './time';

export interface RoundInput {
  id: string;
  roundNumber: number;
  status: RoundStatus;
  result: RoundResult | null;
  /** When the outcome (COMPLETED / NO_SHOW) was recorded. */
  completedAt: string | null;
  slotStartAt?: string | null;
  slotEndAt?: string | null;
}

export interface VerificationInput {
  id: string;
  decision: VerificationDecision;
  decidedAt: string;
}

export interface VisitInput {
  id: string;
  checkedInAt: string;
  checkedOutAt: string | null;
  overstayAlertSentAt?: string | null;
}

export interface DeriveInput {
  rounds: RoundInput[];
  verifications: VerificationInput[];
  visits: VisitInput[];
  now: Date | string;
  /**
   * Cached completion from the candidate row. When given ("sticky" mode, used by
   * recomputeCandidateState), an already-complete candidate keeps its timestamp and a
   * newly complete one gets `now`. When omitted, the timestamp is derived from the rounds:
   * min(completedAt) of FAIL rounds, else max(completedAt) of live rounds.
   */
  previous?: { interviewCompletedAt: string | null };
  /** Campus timezone; enables the "rejection superseded by a later-day booking" rule. */
  timezone?: string;
  /** Settings.overstay_threshold_minutes; enables the overstay flag. */
  overstayThresholdMinutes?: number;
}

export interface CandidateStateResult {
  state: CandidateState;
  complete: boolean;
  completionReason: CompletionReason | null;
  interviewCompletedAt: string | null;
  onCampus: boolean;
  openVisitId: string | null;
  checkedInAt: string | null;
  /** Null unless on campus AND complete. */
  minutesSinceCompletion: number | null;
  /** Null unless on campus AND complete AND a threshold was given. */
  overstay: boolean | null;
  overstayAlertSentAt: string | null;
  roundsTotal: number;
  roundsDone: number;
}

const isTerminal = (r: RoundInput) => r.status === 'COMPLETED' || r.status === 'NO_SHOW';
const ms = (s: string) => new Date(s).getTime();
const maxIso = (a: string, b: string) => (ms(a) >= ms(b) ? a : b);

/** Interview completion (spec 00 §4.3 / spec 04 §6.3). */
export function computeCompletion(rounds: RoundInput[]): {
  complete: boolean;
  reason: CompletionReason | null;
  naturalCompletedAt: string | null;
} {
  const live = rounds.filter((r) => r.status !== 'CANCELLED');
  const failing = live.filter((r) => r.status === 'COMPLETED' && r.result === 'FAIL');
  if (failing.length > 0) {
    const times = failing.map((r) => r.completedAt).filter((t): t is string => !!t);
    const natural = times.length ? times.reduce((a, b) => (ms(a) <= ms(b) ? a : b)) : null;
    return { complete: true, reason: 'REJECTED_MIDWAY', naturalCompletedAt: natural };
  }
  if (live.length > 0 && live.every(isTerminal)) {
    const times = live.map((r) => r.completedAt).filter((t): t is string => !!t);
    const natural = times.length ? times.reduce(maxIso) : null;
    return { complete: true, reason: 'LAST_ROUND_DONE', naturalCompletedAt: natural };
  }
  return { complete: false, reason: null, naturalCompletedAt: null };
}

/** Overstay clock (spec 00 §4.5): anchor = max(interviewCompletedAt, checkedInAt). */
export function computeOverstay(args: {
  interviewCompletedAt: string | null;
  checkedInAt: string | null;
  now: Date | string;
  thresholdMinutes: number;
}): { minutesSinceCompletion: number | null; overstay: boolean | null } {
  if (!args.interviewCompletedAt || !args.checkedInAt) return { minutesSinceCompletion: null, overstay: null };
  const anchor = maxIso(args.interviewCompletedAt, args.checkedInAt);
  const minutes = Math.floor((new Date(args.now).getTime() - ms(anchor)) / 60000);
  return { minutesSinceCompletion: minutes, overstay: minutes >= args.thresholdMinutes };
}

export function deriveCandidateState(input: DeriveInput): CandidateStateResult {
  const nowIso = new Date(input.now).toISOString();
  const live = input.rounds.filter((r) => r.status !== 'CANCELLED');
  const completion = computeCompletion(input.rounds);

  let interviewCompletedAt: string | null = null;
  if (completion.complete) {
    if (input.previous) interviewCompletedAt = input.previous.interviewCompletedAt ?? nowIso;
    else interviewCompletedAt = completion.naturalCompletedAt ?? nowIso;
  }

  const openVisit = input.visits.find((v) => v.checkedOutAt === null) ?? null;
  const latestVerification = [...input.verifications].sort((a, b) => ms(b.decidedAt) - ms(a.decidedAt))[0] ?? null;

  let rejectionCurrent = false;
  if (latestVerification?.decision === 'REJECTED') {
    const after = input.visits.some((v) => ms(v.checkedInAt) > ms(latestVerification.decidedAt));
    rejectionCurrent = !after;
    if (rejectionCurrent && input.timezone) {
      // HR re-booked the candidate for a later day → the old rejection no longer defines the state.
      const rejDay = campusDate(latestVerification.decidedAt, input.timezone);
      const laterBooking = live.some(
        (r) => r.status === 'SCHEDULED' && r.slotStartAt && campusDate(r.slotStartAt, input.timezone!) > rejDay,
      );
      if (laterBooking) rejectionCurrent = false;
    }
  }

  let state: CandidateState;
  if (openVisit && completion.complete) state = 'INTERVIEW_COMPLETE';
  else if (openVisit) state = 'CHECKED_IN';
  else if (rejectionCurrent) state = 'REJECTED_AT_GATE';
  else if (live.length === 0) state = 'UNSCHEDULED';
  else if (completion.complete && input.visits.length > 0) state = 'CHECKED_OUT';
  else if (completion.complete) state = 'INTERVIEW_COMPLETE';
  else state = 'SCHEDULED';

  let minutesSinceCompletion: number | null = null;
  let overstay: boolean | null = null;
  if (openVisit && completion.complete) {
    const o = computeOverstay({
      interviewCompletedAt,
      checkedInAt: openVisit.checkedInAt,
      now: nowIso,
      thresholdMinutes: input.overstayThresholdMinutes ?? Number.POSITIVE_INFINITY,
    });
    minutesSinceCompletion = o.minutesSinceCompletion;
    overstay = input.overstayThresholdMinutes === undefined ? null : o.overstay;
  }

  return {
    state,
    complete: completion.complete,
    completionReason: completion.reason,
    interviewCompletedAt,
    onCampus: !!openVisit,
    openVisitId: openVisit?.id ?? null,
    checkedInAt: openVisit?.checkedInAt ?? null,
    minutesSinceCompletion,
    overstay,
    overstayAlertSentAt: openVisit?.overstayAlertSentAt ?? null,
    roundsTotal: live.length,
    roundsDone: live.filter(isTerminal).length,
  };
}
