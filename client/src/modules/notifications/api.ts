// M6 client API: security alerts, job history, dev email outbox.
import { api } from '../../core/api';

export interface AlertDto {
  id: string;
  type: 'OVERSTAY';
  audienceRole: string;
  visitId: string | null;
  candidateId: string | null;
  candidateName: string | null;
  title: string;
  body: string;
  minutesSinceCompletion: number | null;
  completedAt: string | null;
  checkedInAt: string | null;
  createdAt: string;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedByName: string | null;
  resolvedAt: string | null;
  resolvedReason: string | null;
  open: boolean;
}

export interface JobRun {
  id: string;
  job_name: string;
  started_at: string;
  finished_at: string | null;
  status: 'RUNNING' | 'SUCCESS' | 'PARTIAL' | 'FAILED';
  counts: Record<string, number>;
  error: string | null;
}

export interface JobsOverview {
  serverTime: string;
  runEndpointEnabled: boolean;
  runs: JobRun[];
  notifications: Record<string, number>;
  events: Record<string, number>;
}

export interface OutboxItem {
  id: string;
  templateKey: string;
  recipient: string | null;
  recipientRole: string | null;
  subject: string;
  status: string;
  attempts: number;
  lastError: string | null;
  hasIcs: boolean;
  icsMethod: string | null;
  createdAt: string;
  sentAt: string | null;
  nextAttemptAt: string | null;
}

export interface OutboxDetail {
  id: string;
  templateKey: string;
  recipient: string;
  status: string;
  subject: string;
  text: string;
  ics: string | null;
}

export const alertsApi = {
  list: (status: 'open' | 'all' = 'open') => api.get<AlertDto[]>('/alerts', { query: { status } }),
  count: () => api.get<{ count: number; serverTime: string }>('/alerts/count'),
  acknowledge: (id: string) => api.post<AlertDto>(`/alerts/${id}/ack`),
};

export const jobsApi = {
  overview: () => api.get<JobsOverview>('/admin/jobs'),
  run: (name: 'overstay' | 'purge' | 'dispatcher' | 'sender') =>
    api.post<{ job: string; skipped: boolean; status?: string; counts?: Record<string, number>; error?: string }>(`/admin/jobs/${name}/run`),
};

export const outboxApi = {
  list: () => api.get<OutboxItem[]>('/notifications/outbox'),
  get: (id: string) => api.get<OutboxDetail>(`/notifications/outbox/${id}`),
};

export const ALERT_POLL_MS = 15_000;
