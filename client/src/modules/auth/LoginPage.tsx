// /login (public, no shell). Spec 01 §5: generic error, lockout message with unlock time, rate-limit message;
// an already-logged-in user goes to their landing page; `next` is honoured only if the role may open it.
import { useEffect, useState, type FormEvent } from 'react';
import { matchPath, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { formatDateTime } from '../../../../shared/time';
import { ApiClientError, errorMessage, setCsrfToken } from '../../core/api';
import { useAuth, type MeResponse } from '../../core/auth';
import type { ModuleRoute } from '../../core/types';
import { authApi } from './api';
import './auth.css';

/** Only same-app relative paths, never back to /login. */
export function safeNext(next: string | null): string | null {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return null;
  if (next === '/login' || next.startsWith('/login?') || next.startsWith('/logout')) return null;
  return next;
}

/** May this user open `path`? Looks the path up in the client route table (loaded lazily: no import cycle). */
export async function canOpen(path: string, me: MeResponse): Promise<boolean> {
  const { clientModules } = await import('../registry');
  const pathname = path.split(/[?#]/)[0];
  const routes: ModuleRoute[] = clientModules.flatMap((m) => m.routes);
  const route = routes.find((r) => matchPath({ path: r.path, end: true }, pathname));
  if (!route) return false;
  if (route.public || !route.permission) return true;
  const keys = Array.isArray(route.permission) ? route.permission : [route.permission];
  return keys.some((k) => me.permissions.includes(k));
}

export async function destinationAfterLogin(me: MeResponse, next: string | null): Promise<string> {
  if (me.mustChangePassword) return '/account/password';
  const n = safeNext(next);
  if (n && (await canOpen(n, me))) return n;
  return me.landingPath;
}

export function LoginPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = params.get('next');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [redirect, setRedirect] = useState<string | null>(null);

  // Already logged in (e.g. opened /login in a new tab): go to the landing page.
  useEffect(() => {
    if (auth.status === 'authenticated' && auth.me && !busy && !redirect) {
      void destinationAfterLogin(auth.me, next).then(setRedirect);
    }
  }, [auth.status, auth.me, busy, redirect, next]);

  useEffect(() => {
    document.title = 'Log in · Campus Interviews';
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await authApi.login(email.trim(), password);
      setCsrfToken(res.csrfToken);
      const me = await auth.refresh();
      setPassword('');
      const dest = me ? await destinationAfterLogin(me, next) : res.landingPath;
      navigate(dest, { replace: true });
    } catch (err) {
      setError(loginErrorMessage(err, auth.timezone));
    } finally {
      setBusy(false);
    }
  }

  if (redirect) return <Navigate to={redirect} replace />;

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={onSubmit} noValidate aria-labelledby="login-title">
        <div className="auth-card__brand" aria-hidden="true">
          CI
        </div>
        <h1 id="login-title">Campus Interviews</h1>
        <p className="ui-muted">Log in with your work email.</p>
        {error ? (
          <div className="ui-alert ui-alert--danger" role="alert">
            {error}
          </div>
        ) : null}
        <div className="ui-field">
          <label htmlFor="login-email">Email</label>
          <input
            id="login-email"
            type="email"
            autoComplete="username"
            inputMode="email"
            autoCapitalize="none"
            spellCheck={false}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoFocus
          />
        </div>
        <div className="ui-field">
          <label htmlFor="login-password">Password</label>
          <input id="login-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
        <button type="submit" className="ui-btn ui-btn--primary auth-card__submit" disabled={busy} aria-busy={busy || undefined}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
        <p className="ui-muted auth-card__help">Forgot your password? Ask an administrator to reset it.</p>
      </form>
    </div>
  );
}

export function loginErrorMessage(err: unknown, timezone: string): string {
  if (err instanceof ApiClientError) {
    if (err.code === 'INVALID_CREDENTIALS') return 'Email or password is incorrect.';
    if (err.code === 'ACCOUNT_LOCKED') {
      const until = (err.details as { lockedUntil?: string } | null)?.lockedUntil;
      return until
        ? `Too many failed attempts. This account is locked until ${formatDateTime(until, timezone)}. An administrator can unlock it sooner.`
        : 'Too many failed attempts. This account is temporarily locked.';
    }
    if (err.code === 'RATE_LIMITED' || err.status === 429) return 'Too many login attempts from this device. Wait a few minutes and try again.';
    if (err.code === 'VALIDATION_ERROR') return 'Enter your email and password.';
  }
  return errorMessage(err);
}
