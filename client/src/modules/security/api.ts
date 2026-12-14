// Security desk API client + response types (server: server/src/modules/security).
import { api, ApiClientError } from '../../core/api';
import type { CandidateState, IdDocumentType, RejectionReasonCode, RoundStatus, VerificationDecision } from '../../../../shared/enums';

export interface RoundInfo {
  roundId: string;
  roundNumber: number;
  start: string;
  end: string;
  interviewerName: string;
  status: RoundStatus;
}

export interface TodayItem {
  candidateId: string;
  name: string;
  position: string;
  phoneMasked: string;
  derivedState: CandidateState;
  rounds: RoundInfo[];
  firstRoundStart: string | null;
  openVisitId: string | null;
  lastVerification: { decision: VerificationDecision; reasonCode: RejectionReasonCode | null; at: string } | null;
  thumbnailUrl: string | null;
  thumbnailPurged: boolean;
}

export interface TodayResponse {
  serverTime: string;
  items: TodayItem[];
}

export interface FileRef {
  url: string | null;
  purged: boolean;
  purgedAt: string | null;
  missing: boolean;
  mimeType: string | null;
}

export type Blocker = 'NOT_SCHEDULED_TODAY' | 'ALREADY_CHECKED_IN' | 'REGISTERED_PHOTO_MISSING' | 'REGISTERED_ID_MISSING' | 'INTERVIEW_ALREADY_COMPLETE';

export interface VerifyContext {
  serverTime: string;
  candidate: { id: string; name: string; position: string; phoneMasked: string; derivedState: CandidateState };
  roundsToday: RoundInfo[];
  registered: { photo: FileRef; idDocument: FileRef & { type: IdDocumentType; typeOther: string | null } };
  verificationsToday: Array<{ id: string; decision: VerificationDecision; reasonCode: RejectionReasonCode | null; reason: string | null; guardName: string | null; at: string }>;
  openVisit: { id: string; checkInAt: string } | null;
  eligibility: { canApprove: boolean; canReject: boolean; blockers: Blocker[]; warnings: Array<'PRIOR_REJECTION_TODAY'> };
}

export interface SubmitResult {
  verification: { id: string; decision: VerificationDecision; reasonCode: RejectionReasonCode | null; reason: string | null; at: string; guardId: string };
  campusVisit: { id: string; checkInAt: string } | null;
  derivedState: CandidateState;
}

export interface VisitItem {
  visitId: string;
  candidateId: string;
  name: string;
  position: string;
  thumbnailUrl: string | null;
  thumbnailPurged: boolean;
  checkInAt: string;
  checkedInByName: string;
  derivedState: CandidateState;
  interviewComplete: boolean;
  completedAt: string | null;
  completionClockStart: string | null;
  minutesSinceCompletion: number | null;
  overstay: boolean;
  overstayAlertSentAt: string | null;
  currentOrNextRound: RoundInfo | null;
  roundsToday: RoundInfo[];
}

export interface VisitCounts {
  onCampus: number;
  doneStillOnCampus: number;
  overstay: number;
}

export interface VisitsResponse {
  serverTime: string;
  overstayThresholdMinutes: number;
  counts: VisitCounts;
  items: VisitItem[];
}

export type VisitsView = 'on-campus' | 'done-still-on-campus';

export interface CheckoutResult {
  visitId: string;
  checkOutAt: string;
  checkoutType: 'NORMAL' | 'EARLY';
  derivedState: CandidateState;
}

export const securityApi = {
  today: (q: string, state?: CandidateState) => api.get<TodayResponse>('/security/candidates/today', { query: { q: q.trim() || undefined, state } }),
  verifyContext: (candidateId: string) => api.get<VerifyContext>(`/security/candidates/${encodeURIComponent(candidateId)}/verify-context`),
  submit: (
    candidateId: string,
    idempotencyKey: string,
    input: {
      decision: VerificationDecision;
      livePhoto: Blob;
      idPhoto?: Blob | null;
      reasonCode?: RejectionReasonCode;
      reason?: string;
      acknowledgePriorRejection?: boolean;
    },
  ) => {
    const fd = new FormData();
    fd.append('decision', input.decision);
    if (input.reasonCode) fd.append('reasonCode', input.reasonCode);
    if (input.reason) fd.append('reason', input.reason);
    if (input.acknowledgePriorRejection) fd.append('acknowledgePriorRejection', 'true');
    fd.append('livePhoto', input.livePhoto, 'live.jpg');
    if (input.idPhoto) fd.append('idPhoto', input.idPhoto, 'id.jpg');
    return api.post<SubmitResult>(`/security/candidates/${encodeURIComponent(candidateId)}/verifications`, fd, {
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  },
  visits: (view: VisitsView) => api.get<VisitsResponse>('/security/visits', { query: { view } }),
  checkout: (visitId: string, body: { confirmEarly?: boolean; note?: string | null }) =>
    api.post<CheckoutResult>(`/security/visits/${encodeURIComponent(visitId)}/checkout`, body),
};

// ───────── M6 alert feed (owned by the notifications module; optional) ─────────

export interface SecurityAlert {
  id: string;
  visitId: string | null;
  candidateName: string | null;
  title: string;
  body: string | null;
  minutesSinceCompletion: number | null;
  createdAt: string;
}

/** Normalise whatever shape M6 returns (array or { items }, snake_case or camelCase). */
export function normaliseAlerts(raw: unknown): SecurityAlert[] {
  const list: unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as { items?: unknown[] })?.items) ? (raw as { items: unknown[] }).items : [];
  return list
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string')
    .map((a) => {
      const data = (a.data && typeof a.data === 'object' ? a.data : {}) as Record<string, unknown>;
      const pick = (...keys: string[]) => {
        for (const k of keys) {
          const v = a[k] ?? data[k];
          if (v !== undefined && v !== null) return v;
        }
        return null;
      };
      const mins = pick('minutesSinceCompletion', 'minutes_since_completion');
      return {
        id: String(a.id),
        visitId: (pick('visitId', 'campus_visit_id', 'campusVisitId', 'visit_id') as string | null) ?? null,
        candidateName: (pick('candidateName', 'candidate_name') as string | null) ?? null,
        title: String(pick('title') ?? 'Overstay alert'),
        body: (pick('body') as string | null) ?? null,
        minutesSinceCompletion: typeof mins === 'number' ? mins : null,
        createdAt: String(pick('createdAt', 'created_at') ?? ''),
      };
    });
}

export const alertsApi = {
  /** null = the alert feed is not available (M6 not deployed / no route). */
  async open(): Promise<SecurityAlert[] | null> {
    try {
      return normaliseAlerts(await api.get<unknown>('/alerts', { query: { status: 'open' } }));
    } catch (err) {
      if (err instanceof ApiClientError && (err.status === 404 || err.status === 403 || err.status === 405)) return null;
      throw err;
    }
  },
  ack: (id: string) => api.post<unknown>(`/alerts/${encodeURIComponent(id)}/ack`, {}),
};

export const REASON_LABELS: Record<RejectionReasonCode, string> = {
  FACE_MISMATCH: 'Face does not match',
  ID_DETAILS_MISMATCH: 'ID details do not match',
  NO_ID_PRESENTED: 'No ID presented',
  ID_DAMAGED_OR_SUSPECT: 'ID damaged or suspect',
  NOT_SCHEDULED: 'Not scheduled',
  OTHER: 'Other',
};

export const ID_TYPE_LABELS: Record<IdDocumentType, string> = {
  AADHAAR: 'Aadhaar',
  PAN: 'PAN card',
  PASSPORT: 'Passport',
  DRIVING_LICENCE: 'Driving licence',
  VOTER_ID: 'Voter ID',
  OTHER: 'Other ID',
};

export const BLOCKER_TEXT: Record<Blocker, string> = {
  NOT_SCHEDULED_TODAY: 'No interview round today. Contact HR before letting the candidate in.',
  ALREADY_CHECKED_IN: 'The candidate is already checked in.',
  REGISTERED_PHOTO_MISSING: 'Registered photo is no longer available. Ask HR to re-upload before check-in.',
  REGISTERED_ID_MISSING: 'Registered ID document is no longer available. Ask HR to re-upload before check-in.',
  INTERVIEW_ALREADY_COMPLETE: "All of today's rounds are already done. Contact HR if the candidate needs to re-enter.",
};
