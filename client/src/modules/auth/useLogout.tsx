// Logout control. The M7 header has its own button; this hook/component is for M1 screens and /logout.
import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../app/ui';
import { useAuth } from '../../core/auth';
import { authApi } from './api';

export function useLogout(): () => Promise<void> {
  const auth = useAuth();
  const navigate = useNavigate();
  return useCallback(async () => {
    try {
      await authApi.logout();
    } catch {
      // Session already gone: clear locally anyway.
    }
    auth.clear();
    navigate('/login', { replace: true });
  }, [auth, navigate]);
}

export function LogoutButton() {
  const logout = useLogout();
  return (
    <Button size="sm" variant="ghost" onClick={() => void logout()}>
      Log out
    </Button>
  );
}

/** /logout: logs out and goes to /login (handy as a plain link). */
export function LogoutPage() {
  const logout = useLogout();
  const ran = useRef(false);
  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    void logout();
  }, [logout]);
  return <div className="page-loading">Logging out…</div>;
}
