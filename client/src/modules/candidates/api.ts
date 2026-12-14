// Typed API calls for the M3 screens (server: server/src/modules/candidates/index.ts).
import { api } from '../../core/api';
import type { CandidateState, ConsentMethod, IdDocumentType, RoundResult, RoundStatus } from '../../../../shared/enums';

export interface RoundView {
  id: string;
  candidateId: string;
  roundNumber: number;
  status: RoundStatus;
  result: RoundResult | null;
  slot: { id: string; start: string; end: string; status: string };
  interviewer: { id: string; name: string };
  bookedAt: string;
  rescheduleCount: number;
  completedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  cancelReasonCode: string | null;
  version: number;
}

export interface FileInfo {
  present: boolean;
  purgedAt: string | null;
  contentType: string | null;
}

export interface CandidateDetail {
  id: string;
  name: string;
  email: string;
  phone: string;
  position: string;
  idDocumentType: IdDocumentType;
  idDocumentTypeOther: string | null;
  status: CandidateState;
  stateView: {
    state: CandidateState;
    interviewCompletedAt: string | null;
    onCampus: boolean;
    checkedInAt: string | null;
    roundsTotal: number;
    roundsDone: number;
  };
  files: { photo: FileInfo; idDocument: FileInfo };
  filesPurgedAt: string | null;
  consentWithdrawn: boolean;
  consents: Array<{ id: string; version: string; scope: string; method: string; note: string | null; recordedBy: string | null; recordedAt: string; withdrawnAt: string | null }>;
  rounds: RoundView[];
  verifications: Array<{ id: string; decision: string; reasonCode: string | null; reason: string | null; decidedAt: string; guardName: string | null }>;
  campusVisit: { id: string; checkedInAt: string; checkedOutAt: string | null; checkoutType: string | null } | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface CandidateListItem {
  id: string;
  name: string;
  email: string;
  phone: string;
  position: string;
  status: CandidateState;
  nextRound: { id: string; roundNumber: number; start: string; interviewerName: string } | null;
  roundsCompleted: number;
  roundsActive: number;
  hasGateRejection: boolean;
}

export interface CandidateList {
  items: CandidateListItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface BookableSlot {
  slotId: string;
  interviewer: { id: string; name: string };
  start: string;
  end: string;
}

export interface ConsentText {
  version: string;
  text: string;
}

export interface ConsentPayload {
  accepted: true;
  consentTextVersion: string;
  method: ConsentMethod;
  note?: string;
  aadhaarMasked?: boolean;
}

export const candidatesApi = {
  list: (query: Record<string, string | number | string[] | undefined>) => api.get<CandidateList>('/candidates', { query }),
  get: (id: string) => api.get<CandidateDetail>(`/candidates/${id}`),
  create: (form: FormData) => api.post<CandidateDetail>('/candidates', form),
  update: (id: string, body: Record<string, unknown>) => api.patch<CandidateDetail>(`/candidates/${id}`, body),
  replacePhoto: (id: string, form: FormData) => api.put<CandidateDetail>(`/candidates/${id}/photo`, form),
  replaceIdDocument: (id: string, form: FormData) => api.put<CandidateDetail>(`/candidates/${id}/id-document`, form),
  fileUrl: (id: string, kind: 'photo' | 'id-document') =>
    api.get<{ url: string; expiresAt: string; contentType: string }>(`/candidates/${id}/files/${kind}/url`),
  withdrawConsent: (id: string, reason: string) => api.post<CandidateDetail>(`/candidates/${id}/consent/withdraw`, { reason }),
  consentText: (idType?: string) => api.get<ConsentText>('/consent-text/current', { query: { idType } }),
  bookable: (query: { from?: string; to?: string; interviewerId?: string; candidateId?: string; roundId?: string }) =>
    api.get<BookableSlot[]>('/slots/bookable', { query }),
  book: (candidateId: string, slotId: string, idempotencyKey: string) =>
    api.post<RoundView>(`/candidates/${candidateId}/rounds`, { slotId }, { headers: { 'Idempotency-Key': idempotencyKey } }),
  reschedule: (roundId: string, newSlotId: string, reason?: string) => api.post<RoundView>(`/rounds/${roundId}/reschedule`, { newSlotId, reason }),
  cancel: (roundId: string, reason: string) => api.post<RoundView>(`/rounds/${roundId}/cancel`, { reason }),
};
