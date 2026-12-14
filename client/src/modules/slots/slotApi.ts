// Typed API calls for /api/slots (spec 02 §4).
import { api } from '../../core/api';
import type { SlotStatus } from '../../../../shared/enums';

export type DisplayState = SlotStatus | 'EXPIRED' | 'PAST';

export interface Slot {
  id: string;
  interviewer: { id: string; name: string; active: boolean };
  start: string;
  end: string;
  status: SlotStatus;
  displayState: DisplayState;
  notes: string | null;
  version: number;
  booking: { roundId: string; candidateId: string; candidateName: string; roundNumber: number; roundStatus: string } | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  cancelledBy: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  campusTimezone: string;
}

export interface SlotList {
  items: Slot[];
  page: number;
  pageSize: number;
  total: number;
  from: string;
  to: string;
  campusTimezone: string;
}

export interface Interviewer {
  id: string;
  name: string;
  active: boolean;
}

export interface Conflict {
  id: string;
  start: string;
  end: string;
  status: SlotStatus;
}

export interface BatchItemError {
  index: number;
  code: string;
  message: string;
  conflicts?: Conflict[];
}

export interface ListParams {
  interviewerId?: string[];
  from?: string;
  to?: string;
  status?: SlotStatus[];
  page?: number;
  pageSize?: number;
}

export const slotApi = {
  list: (p: ListParams, signal?: AbortSignal) =>
    api.get<SlotList>('/slots', {
      query: { interviewerId: p.interviewerId, from: p.from, to: p.to, status: p.status, page: p.page, pageSize: p.pageSize },
      signal,
    }),
  get: (id: string) => api.get<Slot>(`/slots/${id}`),
  interviewers: (includeInactive = false) =>
    api.get<{ items: Interviewer[] }>('/slots/interviewers', { query: { includeInactive: includeInactive ? 'true' : undefined } }),
  create: (body: { interviewerId?: string; start: string; end: string; notes?: string | null }) => api.post<Slot>('/slots', body),
  batch: (body: { interviewerId?: string; slots: Array<{ start: string; end: string; notes?: string | null }> }) =>
    api.post<{ items: Slot[] }>('/slots/batch', body),
  update: (id: string, body: { version: number; start?: string; end?: string; notes?: string | null }) => api.patch<Slot>(`/slots/${id}`, body),
  cancel: (id: string, body: { version: number; reason: string; cascade?: boolean }) => api.post<Slot>(`/slots/${id}/cancel`, body),
};
