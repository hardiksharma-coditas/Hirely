import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LANDING_PATHS, ROLES, type Role } from '../../../../../shared/enums';
import { hasPermission, PERMISSION_KEYS, permissionsForRole, type PermissionKey } from '../../../../../shared/permissions';
import { AuthProvider, type MeResponse } from '../../../core/auth';
import { clientModules } from '../../registry';
import { ChangePasswordPage } from '../ChangePasswordPage';
import { module } from '../index';
import { canOpen, LoginPage, safeNext } from '../LoginPage';
import { SettingsPage, validateSettings } from '../SettingsPage';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function meFor(role: Role, mustChangePassword = false): MeResponse {
  return {
    user: { id: 'u1', name: `Test ${role}`, email: 'me@example.test', role },
    permissions: permissionsForRole(role),
    mustChangePassword,
    csrfToken: 'csrf',
    landingPath: LANDING_PATHS[role],
    config: { campusTimezone: 'Asia/Kolkata', campusName: 'Main', serverTime: new Date().toISOString() },
  };
}

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
}

function renderAt(path: string, element: ReactNode, routePath: string) {
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={routePath} element={element} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </AuthProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LoginPage', () => {
  function stubLogin(role: Role, loginResponse: () => Response) {
    let loggedIn = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/auth/me')) return loggedIn ? json(meFor(role)) : json({ error: { code: 'UNAUTHENTICATED', message: 'Please log in.' } }, 401);
      if (url.includes('/api/auth/login')) {
        const r = loginResponse();
        if (r.ok) loggedIn = true;
        return r;
      }
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('logs in and goes to the landing page', async () => {
    stubLogin('HR', () => json({ user: meFor('HR').user, mustChangePassword: false, csrfToken: 'c', landingPath: '/hr' }));
    renderAt('/login', <LoginPage />, '/login');
    await userEvent.type(await screen.findByLabelText('Email'), 'hr@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'correct horse battery');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/hr'));
  });

  it('honours ?next only when the role may open it', async () => {
    stubLogin('HR', () => json({ user: meFor('HR').user, mustChangePassword: false, csrfToken: 'c', landingPath: '/hr' }));
    renderAt('/login?next=%2Fadmin%2Fusers', <LoginPage />, '/login');
    await userEvent.type(await screen.findByLabelText('Email'), 'hr@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'correct horse battery');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/hr$/));
  });

  it('shows the generic error, the lockout time and the rate-limit message', async () => {
    let next: Response = json({ error: { code: 'INVALID_CREDENTIALS', message: 'x' } }, 401);
    stubLogin('HR', () => next);
    renderAt('/login', <LoginPage />, '/login');
    await userEvent.type(await screen.findByLabelText('Email'), 'hr@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'wrong password');
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Email or password is incorrect.');

    next = json({ error: { code: 'ACCOUNT_LOCKED', message: 'x', details: { lockedUntil: '2026-12-14T10:30:00.000Z' } } }, 423);
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText(/locked until/)).toBeInTheDocument();

    next = json({ error: { code: 'RATE_LIMITED', message: 'x' } }, 429);
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }));
    expect(await screen.findByText(/Too many login attempts/)).toBeInTheDocument();
  });

  it('redirects an already logged-in user to their landing page', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(meFor('SECURITY'))));
    renderAt('/login', <LoginPage />, '/login');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/security'));
  });

  it('safeNext rejects external and login URLs', () => {
    expect(safeNext('https://evil.example')).toBeNull();
    expect(safeNext('//evil.example')).toBeNull();
    expect(safeNext('/login?next=/x')).toBeNull();
    expect(safeNext('/candidates/1')).toBe('/candidates/1');
  });
});

describe('ChangePasswordPage', () => {
  it('validates locally, then submits and refreshes', async () => {
    let changed = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/auth/me')) return json(meFor('INTERVIEWER', !changed));
      if (url.includes('/api/auth/password-policy')) return json({ minLength: 10, maxLength: 128, hint: 'Use 10–128 characters.' });
      if (url.includes('/api/auth/change-password')) {
        const body = JSON.parse(String(init?.body));
        if (body.currentPassword !== 'old password 1') return json({ error: { code: 'INVALID_CREDENTIALS', message: 'x' } }, 401);
        changed = true;
        return new Response(null, { status: 204 });
      }
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/account/password', <ChangePasswordPage />, '/account/password');
    expect(await screen.findByText(/must change your password/)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Current password'), 'wrong one');
    await userEvent.type(screen.getByLabelText('New password'), 'short');
    await userEvent.type(screen.getByLabelText('Confirm new password'), 'other');
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('Use at least 10 characters.')).toBeInTheDocument();
    expect(screen.getByText('The passwords do not match.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('change-password'))).toBe(false);

    await userEvent.clear(screen.getByLabelText('New password'));
    await userEvent.type(screen.getByLabelText('New password'), 'a long new passphrase');
    await userEvent.clear(screen.getByLabelText('Confirm new password'));
    await userEvent.type(screen.getByLabelText('Confirm new password'), 'a long new passphrase');
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('Current password is incorrect.')).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText('Current password'));
    await userEvent.type(screen.getByLabelText('Current password'), 'old password 1');
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/interviewer'));
  });
});

describe('SettingsPage', () => {
  const saved = {
    overstayThresholdMinutes: 15,
    retentionDays: 15,
    emailSenderAddress: 'a@example.com',
    emailSenderName: 'Campus Interviews',
    overstayEmailEnabled: false,
    securityAlertEmail: null,
    updatedAt: '2026-12-14T10:00:00.000Z',
    updatedBy: { id: 'a1', name: 'Asha Admin' },
  };

  it('validates ranges inline', () => {
    const d = { overstayThresholdMinutes: '0', retentionDays: '91', emailSenderAddress: '', emailSenderName: '', overstayEmailEnabled: false, securityAlertEmail: '' };
    expect(Object.keys(validateSettings(d, saved)).sort()).toEqual(['emailSenderAddress', 'emailSenderName', 'overstayThresholdMinutes', 'retentionDays']);
    expect(validateSettings({ ...d, overstayThresholdMinutes: '30', retentionDays: '7', emailSenderAddress: 'x@y.z', emailSenderName: 'N' }, saved)).toEqual({});
    expect(validateSettings({ ...d, overstayThresholdMinutes: '30', retentionDays: '7', emailSenderName: 'N' }, { ...saved, emailSenderAddress: null })).toEqual({});
  });

  it('shows last updated, warns when lowering retention and saves', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/auth/me')) return json(meFor('ADMIN'));
      if (url.includes('/api/admin/settings') && init?.method === 'PUT') return json({ ...saved, ...JSON.parse(String(init.body)) });
      if (url.includes('/api/admin/settings')) return json(saved);
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/admin/settings', <SettingsPage />, '/admin/settings');
    expect(await screen.findByText(/by Asha Admin/)).toBeInTheDocument();
    const retention = screen.getByLabelText('Retention (days)');
    await userEvent.clear(retention);
    await userEvent.type(retention, '7');
    expect(screen.getByText(/will be deleted at the next daily purge/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText(/Settings saved/)).toBeInTheDocument();
    const put = fetchMock.mock.calls.find(([, i]) => i?.method === 'PUT')!;
    expect(JSON.parse(String(put[1]!.body))).toMatchObject({ retentionDays: 7, overstayThresholdMinutes: 15, emailSenderAddress: 'a@example.com' });
  });
});

// ───────── T1.5 (screens): routes and navigation per role (spec 01 §7.1, AC 14, 17) ─────────

describe('RBAC: client routes and navigation', () => {
  const routes = clientModules.flatMap((m) => m.routes);
  const nav = clientModules.flatMap((m) => m.navItems);
  const OPEN_ROUTES = new Set(['/account/password', '/forbidden']);

  function allowed(role: Role, permission: PermissionKey | PermissionKey[] | undefined) {
    if (!permission) return true;
    return (Array.isArray(permission) ? permission : [permission]).some((k) => hasPermission(role, k));
  }

  it('every non-public screen route declares a known permission key (unless it is an any-user page)', () => {
    const missing = routes.filter((r) => !r.public && !r.permission && !OPEN_ROUTES.has(r.path)).map((r) => r.path);
    expect(missing).toEqual([]);
    for (const r of routes) {
      const keys = r.permission ? (Array.isArray(r.permission) ? r.permission : [r.permission]) : [];
      for (const k of keys) expect(PERMISSION_KEYS).toContain(k);
    }
  });

  it('each nav item for a role points at a screen that role may open (AC 17)', () => {
    const problems: string[] = [];
    for (const n of nav) {
      const route = routes.find((r) => r.path === n.path);
      if (!route) {
        problems.push(`nav ${n.label} → ${n.path} has no route`);
        continue;
      }
      for (const role of n.roles) if (!allowed(role, route.permission)) problems.push(`${role} sees nav "${n.label}" but cannot open ${n.path}`);
    }
    expect(problems).toEqual([]);
  });

  it('M1 screens follow the matrix: users/settings for ADMIN only; login, password for all', async () => {
    const expectations: Record<string, Role[]> = {
      '/admin/users': ['ADMIN'],
      '/admin/users/new': ['ADMIN'],
      '/admin/users/x': ['ADMIN'],
      '/admin/settings': ['ADMIN'],
      '/account/password': [...ROLES],
      '/login': [...ROLES],
    };
    for (const [path, roles] of Object.entries(expectations)) {
      for (const role of ROLES) expect(await canOpen(path, meFor(role)), `${role} ${path}`).toBe(roles.includes(role));
    }
  });

  it('each role can open its landing page and none of the screens reserved for other roles', async () => {
    const reserved: Record<string, Role> = {
      '/admin/users': 'ADMIN',
      '/admin/settings': 'ADMIN',
      '/candidates': 'HR',
      '/interviewer': 'INTERVIEWER',
      '/security': 'SECURITY',
    };
    for (const role of ROLES) {
      const me = meFor(role);
      if (routes.some((r) => r.path === me.landingPath)) expect(await canOpen(me.landingPath, me)).toBe(true);
      for (const [path, owner] of Object.entries(reserved)) {
        if (!routes.some((r) => r.path === path)) continue; // module not built yet
        expect(await canOpen(path, me), `${role} → ${path}`).toBe(role === owner);
      }
    }
  });

  it('M1 exports the admin navigation', () => {
    expect(module.navItems.filter((n) => n.roles.includes('ADMIN')).map((n) => n.path)).toEqual(expect.arrayContaining(['/admin/users', '/admin/settings']));
    expect(module.routes.find((r) => r.path === '/login')).toMatchObject({ public: true, layout: 'none' });
  });
});
