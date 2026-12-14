// M1 client API (spec 01 §4).
import type { Role } from '../../../../shared/enums';
import { api, ApiClientError, UNAUTHORIZED_EVENT } from '../../core/api';

export interface LoginResponse {
  user: { id: string; name: string; email: string; role: Role };
  mustChangePassword: boolean;
  csrfToken: string;
  landingPath: string;
}

export interface UserSummary {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: boolean;
  lastLoginAt: string | null;
  locked: boolean;
}

export interface UserDetail extends UserSummary {
  mustChangePassword: boolean;
  lockedUntil: string | null;
  createdAt: string;
  updatedAt: string;
  deactivatedAt: string | null;
  deactivatedBy: { id: string; name: string } | null;
}

export interface UserList {
  items: UserSummary[];
  total: number;
  page: number;
  pageSize: number;
}

export interface FutureRound {
  roundId: string;
  slotId: string;
  startAt: string;
  endAt: string;
}

export interface AdminSettings {
  overstayThresholdMinutes: number;
  retentionDays: number;
  emailSenderAddress: string | null;
  emailSenderName: string;
  overstayEmailEnabled: boolean;
  securityAlertEmail: string | null;
  updatedAt: string;
  updatedBy: { id: string; name: string } | null;
}

export type SettingsInput = Omit<AdminSettings, 'updatedAt' | 'updatedBy'>;

export interface PasswordPolicy {
  minLength: number;
  maxLength: number;
  hint: string;
}

export const DEFAULT_POLICY: PasswordPolicy = {
  minLength: 10,
  maxLength: 128,
  hint: 'Use 10–128 characters. It must not be your email address or a common password. A passphrase of a few words works well.',
};

/**
 * POST /auth/change-password. Uses fetch directly because a wrong *current* password answers
 * 401 INVALID_CREDENTIALS (spec 01 §4.1), and core api.ts treats every 401 as "session expired"
 * (it would log the user out of the UI). A real expiry (401 UNAUTHENTICATED) is still forwarded.
 */
async function changePassword(currentPassword: string, newPassword: string, csrfToken: string): Promise<void> {
  const res = await fetch('/api/auth/change-password', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ currentPassword, newPassword }),
    credentials: 'same-origin',
  });
  if (res.status === 204 || res.ok) return;
  const data = res.headers.get('content-type')?.includes('application/json') ? await res.json().catch(() => null) : null;
  const err = data?.error ?? {};
  if (res.status === 401 && err.code !== 'INVALID_CREDENTIALS') window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
  throw new ApiClientError(res.status, err.code ?? `HTTP_${res.status}`, err.message ?? res.statusText, err.details ?? null);
}

export const authApi = {
  login: (email: string, password: string) => api.post<LoginResponse>('/auth/login', { email, password }),
  logout: () => api.post<void>('/auth/logout'),
  changePassword,
  passwordPolicy: () => api.get<PasswordPolicy>('/auth/password-policy'),

  listUsers: (q: { q?: string; role?: Role | ''; active?: 'true' | 'false' | ''; page?: number; pageSize?: number; sort?: string }, signal?: AbortSignal) =>
    api.get<UserList>('/admin/users', { query: q, signal }),
  getUser: (id: string, signal?: AbortSignal) => api.get<UserDetail>(`/admin/users/${encodeURIComponent(id)}`, { signal }),
  createUser: (body: { name: string; email: string; role: Role; temporaryPassword?: string }) =>
    api.post<{ user: UserDetail; temporaryPassword: string }>('/admin/users', body),
  updateUser: (id: string, body: { name?: string; email?: string; role?: Role }) => api.patch<UserDetail>(`/admin/users/${encodeURIComponent(id)}`, body),
  futureRounds: (id: string) => api.get<{ count: number; rounds: FutureRound[] }>(`/admin/users/${encodeURIComponent(id)}/future-rounds`),
  deactivate: (id: string, reason?: string) => api.post<UserDetail & { slotsCancelled: number }>(`/admin/users/${encodeURIComponent(id)}/deactivate`, { reason: reason || undefined }),
  reactivate: (id: string) => api.post<UserDetail>(`/admin/users/${encodeURIComponent(id)}/reactivate`),
  resetPassword: (id: string) => api.post<{ temporaryPassword: string }>(`/admin/users/${encodeURIComponent(id)}/reset-password`, {}),
  unlock: (id: string) => api.post<void>(`/admin/users/${encodeURIComponent(id)}/unlock`),

  getSettings: (signal?: AbortSignal) => api.get<AdminSettings>('/admin/settings', { signal }),
  saveSettings: (body: SettingsInput) => api.put<AdminSettings>('/admin/settings', body),
};

/** Per-field messages from a 422 VALIDATION_ERROR / PASSWORD_POLICY body. */
export function fieldErrors(details: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const fields = (details as { fields?: Array<{ path: string; message: string }> } | null)?.fields;
  if (Array.isArray(fields)) for (const f of fields) if (!out[f.path]) out[f.path] = f.message;
  return out;
}
