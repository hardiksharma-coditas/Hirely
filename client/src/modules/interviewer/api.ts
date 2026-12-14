// M4 client API wrappers + types (mirror server/src/modules/interviewer/service.ts DTOs).
import { api } from '../../core/api';
import type { CandidateState, CompletionReason, RoundResult, RoundStatus } from '../../../../shared/enums';

export type RoundScope = 'upcoming' | 'needs_outcome' | 'past';

export interface RoundDto {
  roundId: string;
  roundNumber: number;
  totalRounds: number;
  otherScheduledRounds: number;
  status: RoundStatus;
  result: RoundResult | null;
  slot: { id: string; start: string; end: string };
  candidate: { id: string; name: string; position: string; derivedState: CandidateState };
  interviewerName: string;
  feedback: string | null;
  noShowNote: string | null;
  outcomeRecordedAt: string | null;
  outcomeRecordedBy: string | null;
  lastCorrectedAt: string | null;
  cancelReasonCode: string | null;
  canRecordOutcome: boolean;
  canCorrect: boolean;
  correctableUntil: string | null;
  version: number;
}

export interface RoundList {
  items: RoundDto[];
  page: number;
  pageSize: number;
  total: number;
  counts: { upcoming: number; needs_outcome: number };
}

export interface CandidateDetail {
  id: string;
  name: string;
  position: string;
  derivedState: CandidateState;
  photoUrl: string | null;
  photoExpiresAt: string | null;
  photoRemoved: boolean;
  rounds: Array<RoundDto & { isMine: boolean; start: string }>;
  interviewCompletedAt: string | null;
  completionReason: CompletionReason | null;
}

export interface OutcomeResponse extends Omit<RoundDto, 'candidate'> {
  candidate: RoundDto['candidate'] & { interviewCompletedAt: string | null; completionReason: CompletionReason | null };
  autoCancelledRoundIds: string[];
  notice: string | null;
}

export const interviewerApi = {
  listRounds: (scope: RoundScope, page = 1, pageSize = 100) => api.get<RoundList>('/interviewer/rounds', { query: { scope, page, pageSize } }),
  candidate: (id: string) => api.get<CandidateDetail>(`/interviewer/candidates/${id}`),
  complete: (roundId: string, body: { result: RoundResult; feedback: string | null; version: number }) =>
    api.post<OutcomeResponse>(`/rounds/${roundId}/complete`, body),
  noShow: (roundId: string, body: { note: string | null; version: number }) => api.post<OutcomeResponse>(`/rounds/${roundId}/no-show`, body),
  correct: (
    roundId: string,
    body: { status: 'COMPLETED' | 'NO_SHOW'; result: RoundResult | null; feedback: string | null; note?: string | null; correctionReason: string; version: number },
  ) => api.patch<OutcomeResponse>(`/rounds/${roundId}/outcome`, body),
};

/** Gate-status chip text for a derived candidate state (spec 04 §5.1). */
export function gateChip(state: CandidateState): { label: string; tone: 'muted' | 'ok' | 'bad' | 'info' } {
  switch (state) {
    case 'CHECKED_IN':
      return { label: 'On campus', tone: 'ok' };
    case 'INTERVIEW_COMPLETE':
      return { label: 'Interview complete', tone: 'info' };
    case 'REJECTED_AT_GATE':
      return { label: 'Rejected at gate', tone: 'bad' };
    case 'CHECKED_OUT':
      return { label: 'Checked out', tone: 'muted' };
    default:
      return { label: 'Not arrived', tone: 'muted' };
  }
}
