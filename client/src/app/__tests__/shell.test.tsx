import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../../../../shared/enums';
import { LANDING_PATHS } from '../../../../shared/enums';
import { permissionsForRole } from '../../../../shared/permissions';
import { AuthProvider } from '../../core/auth';
import type { ModuleRoute, NavItem } from '../../core/types';
import { AppRoutes, activeNavItem, navForRole, Shell } from '../App';
import { StateBadge } from '../ui';

const Overstays = () => <span data-testid="overstay-badge">3</span>;

const NAV: NavItem[] = [
  { label: 'Dashboard', path: '/admin', roles: ['ADMIN'], order: 0 },
  { label: 'Audit log', path: '/admin/audit', roles: ['ADMIN'], order: 90 },
  { label: 'Users', path: '/admin/users', roles: ['ADMIN'], order: 10 },
  { label: 'Dashboard', path: '/hr', roles: ['HR'], order: 0 },
  { label: 'Candidates', path: '/candidates', roles: ['HR'], order: 10 },
  { label: 'My rounds', path: '/interviewer', roles: ['INTERVIEWER'], order: 0 },
  { label: "Today's candidates", path: '/security', roles: ['SECURITY'], order: 0 },
  { label: 'Done, still on campus', path: '/security/done', roles: ['SECURITY'], order: 20, Badge: Overstays },
  { label: 'On campus now', path: '/security/on-campus', roles: ['SECURITY'], order: 10 },
];

function mockMe(role: Role | null) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/auth/me')) {
      if (!role) return new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'Please log in.' } }), { status: 401, headers: { 'content-type': 'application/json' } });
      return new Response(
        JSON.stringify({
          user: { id: 'u1', name: `Test ${role}`, email: 'u1@example.test', role },
          permissions: permissionsForRole(role),
          mustChangePassword: false,
          csrfToken: 't',
          landingPath: LANDING_PATHS[role],
          config: { campusTimezone: 'Asia/Kolkata', campusName: 'Main', serverTime: new Date().toISOString() },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/api/auth/logout')) return new Response(null, { status: 204 });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('navForRole', () => {
  it('returns only the role entries, sorted by order', () => {
    expect(navForRole('ADMIN', NAV).map((n) => n.label)).toEqual(['Dashboard', 'Users', 'Audit log']);
    expect(navForRole('SECURITY', NAV).map((n) => n.path)).toEqual(['/security', '/security/on-campus', '/security/done']);
    expect(navForRole('INTERVIEWER', NAV).map((n) => n.label)).toEqual(['My rounds']);
    expect(navForRole(null, NAV)).toEqual([]);
  });

  it('picks the longest matching item as active', () => {
    const sec = navForRole('SECURITY', NAV);
    expect(activeNavItem('/security/on-campus', sec)?.path).toBe('/security/on-campus');
    expect(activeNavItem('/security', sec)?.path).toBe('/security');
    expect(activeNavItem('/securityx', sec)).toBeUndefined();
  });
});

describe('Shell', () => {
  beforeEach(() => {
    document.documentElement.style.removeProperty('--shell-bottom-nav-height');
  });

  it.each([
    ['ADMIN', ['Dashboard', 'Users', 'Audit log']],
    ['HR', ['Dashboard', 'Candidates']],
    ['INTERVIEWER', ['My rounds']],
    ['SECURITY', ["Today's candidates", 'On campus now', 'Done, still on campus']],
  ] as const)('%s sees exactly its nav entries, its name, role and a logout button', async (role, labels) => {
    mockMe(role);
    render(
      <AuthProvider>
        <MemoryRouter initialEntries={[LANDING_PATHS[role]]}>
          <Shell navItems={NAV}>
            <p>content</p>
          </Shell>
        </MemoryRouter>
      </AuthProvider>,
    );
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await waitFor(() => expect(within(nav).getAllByRole('link').map((a) => a.textContent?.replace('3', '').trim())).toEqual([...labels]));
    expect(screen.getByText(`Test ${role}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /log out/i })).toBeInTheDocument();
  });

  it('renders badges and marks only the best match active (security sub-route)', async () => {
    mockMe('SECURITY');
    render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/security/on-campus']}>
          <Shell navItems={NAV}>
            <p>content</p>
          </Shell>
        </MemoryRouter>
      </AuthProvider>,
    );
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await waitFor(() => expect(within(nav).getAllByRole('link')).toHaveLength(3));
    expect(within(nav).getByTestId('overstay-badge')).toBeInTheDocument();
    const active = nav.querySelectorAll('a.active');
    expect(active).toHaveLength(1);
    expect(active[0].getAttribute('href')).toBe('/security/on-campus');
    expect(document.querySelector('.shell')?.classList.contains('shell--tabs')).toBe(true);
  });

  it('logs out through the API and clears the session', async () => {
    const fetchMock = mockMe('HR');
    render(
      <AuthProvider>
        <MemoryRouter initialEntries={['/hr']}>
          <Routes>
            <Route path="/hr" element={<Shell navItems={NAV}><p>hr page</p></Shell>} />
            <Route path="/login" element={<p>login page</p>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>,
    );
    await screen.findByText('Test HR');
    await userEvent.click(screen.getByRole('button', { name: /log out/i }));
    expect(await screen.findByText('login page')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u, init]) => String(u).includes('/api/auth/logout') && init?.method === 'POST')).toBe(true);
  });
});

describe('routing guards', () => {
  const routes: ModuleRoute[] = [
    { path: '/login', element: <p>login page</p>, public: true, layout: 'none' },
    { path: '/hr', element: <p>hr page</p>, permission: 'dashboard.hr' },
    { path: '/admin', element: <p>admin page</p>, permission: 'dashboard.admin' },
  ];
  const renderAt = (path: string) =>
    render(
      <AuthProvider>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes routes={routes} />
        </MemoryRouter>
      </AuthProvider>,
    );

  it('redirects / to the landing page', async () => {
    mockMe('HR');
    renderAt('/');
    expect(await screen.findByText('hr page')).toBeInTheDocument();
  });

  it('shows the 403 page for a URL the role cannot use', async () => {
    mockMe('HR');
    renderAt('/admin');
    expect(await screen.findByText("You don't have access to this page")).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /home page/i })).toHaveAttribute('href', '/hr');
  });

  it('sends anonymous users to login', async () => {
    mockMe(null);
    renderAt('/hr');
    expect(await screen.findByText('login page')).toBeInTheDocument();
  });
});

describe('StateBadge', () => {
  it('always shows a text label with one tone per state', () => {
    render(
      <>
        <StateBadge state="CHECKED_IN" />
        <StateBadge state="REJECTED_AT_GATE" />
      </>,
    );
    expect(screen.getByText('Checked in')).toHaveClass('ui-chip--info');
    expect(screen.getByText('Rejected at gate')).toHaveClass('ui-chip--danger');
  });
});
