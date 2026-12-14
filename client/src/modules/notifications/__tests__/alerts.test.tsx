import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../../../core/auth';
import type { AlertDto } from '../api';
import { OverstayBadge } from '../components';
import { module } from '../index';
import { SecurityAlertsPage } from '../pages';

const me = {
  user: { id: 'u1', name: 'Guard', email: 'g@example.test', role: 'SECURITY' },
  permissions: ['alerts.security'],
  mustChangePassword: false,
  csrfToken: 'csrf',
  landingPath: '/security',
  config: { campusTimezone: 'Asia/Kolkata', campusName: 'Main', serverTime: '2026-12-14T04:30:00.000Z' },
};

function alert(over: Partial<AlertDto> = {}): AlertDto {
  return {
    id: 'a1',
    type: 'OVERSTAY',
    audienceRole: 'SECURITY',
    visitId: 'v1',
    candidateId: 'c1',
    candidateName: 'Asha Candidate',
    title: 'Still on campus: Asha Candidate',
    body: '',
    minutesSinceCompletion: 17,
    completedAt: '2026-12-14T04:15:00.000Z',
    checkedInAt: '2026-12-14T03:10:00.000Z',
    createdAt: '2026-12-14T04:30:00.000Z',
    acknowledgedAt: null,
    acknowledgedBy: null,
    acknowledgedByName: null,
    resolvedAt: null,
    resolvedReason: null,
    open: true,
    ...over,
  };
}

let state: { alerts: AlertDto[]; acked: string[] };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  state = { alerts: [alert()], acked: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/auth/me')) return json(me);
      if (url.startsWith('/api/alerts/count')) return json({ count: state.alerts.filter((a) => a.open).length, serverTime: me.config.serverTime });
      const ack = /^\/api\/alerts\/([^/]+)\/ack$/.exec(url);
      if (ack && init?.method === 'POST') {
        state.acked.push(ack[1]);
        state.alerts = state.alerts.map((a) => (a.id === ack[1] ? { ...a, open: false, acknowledgedAt: '2026-12-14T04:31:00.000Z', acknowledgedByName: 'Guard' } : a));
        return json(state.alerts.find((a) => a.id === ack[1]));
      }
      if (url.startsWith('/api/alerts')) {
        const all = url.includes('status=all');
        return json(all ? state.alerts : state.alerts.filter((a) => a.open));
      }
      return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const wrap = (ui: React.ReactNode) =>
  render(
    <AuthProvider>
      <MemoryRouter>{ui}</MemoryRouter>
    </AuthProvider>,
  );

describe('notifications client module', () => {
  it('registers the security alerts nav item with a badge', () => {
    const nav = module.navItems.find((n) => n.path === '/security/alerts')!;
    expect(nav.roles).toEqual(['SECURITY']);
    expect(nav.Badge).toBe(OverstayBadge);
    expect(module.routes.find((r) => r.path === '/security/alerts')!.permission).toBe('alerts.security');
  });

  it('badge shows the unacknowledged count and hides at zero', async () => {
    wrap(<OverstayBadge />);
    expect(await screen.findByRole('status')).toHaveTextContent('1');
    state.alerts = [];
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('lists open alerts in campus time and acknowledges one', async () => {
    wrap(<SecurityAlertsPage />);
    expect(await screen.findByText(/Asha Candidate — still on campus/)).toBeInTheDocument();
    expect(screen.getByText('17 min since interview completed')).toBeInTheDocument();
    expect(screen.getByText('Completed 09:45')).toBeInTheDocument(); // 04:15Z = 09:45 IST
    await userEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(state.acked).toEqual(['a1']));
    expect(await screen.findByText('No open overstay alerts.')).toBeInTheDocument();
  });
});
