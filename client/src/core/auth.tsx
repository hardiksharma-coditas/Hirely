// Auth context, loaded from GET /api/auth/me. M1 adds the real login/logout flows on top.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Role } from '../../../shared/enums';
import type { PermissionKey } from '../../../shared/permissions';
import { api, ApiClientError, setCsrfToken, UNAUTHORIZED_EVENT } from './api';

export interface MeResponse {
  user: { id: string; name: string; email: string; role: Role };
  permissions: PermissionKey[];
  mustChangePassword: boolean;
  csrfToken: string;
  landingPath: string;
  config: { campusTimezone: string; campusName: string; serverTime: string };
}

export interface AuthState {
  status: 'loading' | 'authenticated' | 'anonymous';
  me: MeResponse | null;
  user: MeResponse['user'] | null;
  /** Campus timezone for display (falls back to Asia/Kolkata before login). */
  timezone: string;
  can: (key: PermissionKey | PermissionKey[]) => boolean;
  /** Re-fetch /api/auth/me (call after login, logout or password change). */
  refresh: () => Promise<MeResponse | null>;
  /** Clear local auth state (M1's logout calls POST /api/auth/logout first). */
  clear: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<MeResponse | null>(null);
  const [status, setStatus] = useState<AuthState['status']>('loading');

  const refresh = useCallback(async () => {
    try {
      const data = await api.get<MeResponse>('/auth/me');
      setCsrfToken(data.csrfToken);
      setMe(data);
      setStatus('authenticated');
      return data;
    } catch (err) {
      if (!(err instanceof ApiClientError) || err.status !== 401) console.error(err);
      setCsrfToken(null);
      setMe(null);
      setStatus('anonymous');
      return null;
    }
  }, []);

  const clear = useCallback(() => {
    setCsrfToken(null);
    setMe(null);
    setStatus('anonymous');
  }, []);

  useEffect(() => {
    void refresh();
    const onUnauthorized = () => clear();
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, [refresh, clear]);

  const value = useMemo<AuthState>(
    () => ({
      status,
      me,
      user: me?.user ?? null,
      timezone: me?.config.campusTimezone ?? 'Asia/Kolkata',
      can: (key) => {
        if (!me) return false;
        const keys = Array.isArray(key) ? key : [key];
        return keys.some((k) => me.permissions.includes(k));
      },
      refresh,
      clear,
    }),
    [status, me, refresh, clear],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
