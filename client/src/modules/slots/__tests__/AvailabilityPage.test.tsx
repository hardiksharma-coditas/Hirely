import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Slot } from '../slotApi';

const authState = {
  role: 'INTERVIEWER' as 'INTERVIEWER' | 'HR',
};

vi.mock('../../../core/auth', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'iv-1', name: 'A. Rao', email: 'a@x.test', role: authState.role },
    timezone: 'Asia/Kolkata',
    can: () => true,
  }),
}));

import { AvailabilityPage } from '../AvailabilityPage';

function slot(over: Partial<Slot>): Slot {
  return {
    id: 's1',
    interviewer: { id: 'iv-1', name: 'A. Rao', active: true },
    start: '2099-12-15T04:30:00.000Z',
    end: '2099-12-15T05:30:00.000Z',
    status: 'FREE',
    displayState: 'FREE',
    notes: null,
    version: 1,
    booking: null,
    createdBy: 'iv-1',
    createdAt: '2099-12-01T00:00:00.000Z',
    updatedAt: '2099-12-01T00:00:00.000Z',
    cancelledBy: null,
    cancelledAt: null,
    cancelReason: null,
    campusTimezone: 'Asia/Kolkata',
    ...over,
  };
}

let calls: Array<{ url: string; method: string; body?: string }> = [];
let listItems: Slot[] = [];

beforeEach(() => {
  calls = [];
  listItems = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined });
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
      if (url.startsWith('/api/slots/interviewers')) return json({ items: [{ id: 'iv-1', name: 'A. Rao', active: true }] });
      if (url.startsWith('/api/slots?')) return json({ items: listItems, page: 1, pageSize: 50, total: listItems.length, from: '', to: '', campusTimezone: 'Asia/Kolkata' });
      if (url === '/api/slots' && init?.method === 'POST')
        return json({ error: { code: 'SLOT_OVERLAP', message: 'This slot overlaps another slot.', details: { conflicts: [{ id: 'x', start: '2099-12-15T04:30:00.000Z', end: '2099-12-15T05:30:00.000Z', status: 'FREE' }] } } }, 409);
      return json({}, 404);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AvailabilityPage', () => {
  it('interviewer list view shows own slots, booking info and the empty state', async () => {
    listItems = [
      slot({}),
      slot({ id: 's2', status: 'BOOKED', displayState: 'BOOKED', start: '2099-12-16T04:30:00.000Z', end: '2099-12-16T05:30:00.000Z', booking: { roundId: 'r', candidateId: 'c', candidateName: 'S. Iyer', roundNumber: 2, roundStatus: 'SCHEDULED' } }),
    ];
    render(
      <MemoryRouter initialEntries={['/availability?view=list&status=FREE&status=BOOKED']}>
        <AvailabilityPage />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'My availability' })).toBeInTheDocument();
    expect(await screen.findByText('S. Iyer · R2')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Interviewer' })).not.toBeInTheDocument();
    const listCall = calls.find((c) => c.url.startsWith('/api/slots?'))!;
    expect(listCall.url).toContain('status=FREE');
    expect(listCall.url).not.toContain('interviewerId');
  });

  it('booked slot panel tells interviewers to contact HR', async () => {
    listItems = [slot({ id: 's2', status: 'BOOKED', displayState: 'BOOKED', booking: { roundId: 'r', candidateId: 'c', candidateName: 'S. Iyer', roundNumber: 1, roundStatus: 'SCHEDULED' } })];
    render(
      <MemoryRouter initialEntries={['/availability?view=list']}>
        <AvailabilityPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
    expect(screen.getByText('This slot is booked. Contact HR to reschedule or cancel.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel slot/ })).not.toBeInTheDocument();
  });

  it('create dialog shows overlap conflicts from the server', async () => {
    render(
      <MemoryRouter initialEntries={['/availability?view=list']}>
        <AvailabilityPage />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Create slot' }));
    const dialog = screen.getByRole('dialog', { name: 'Create slot' });
    fireEvent.change(dialog.querySelector('input[type="date"]')!, { target: { value: '2099-12-15' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Create slot' }).at(-1)!);
    expect(await screen.findByText(/Conflicts with 10:00–11:00/)).toBeInTheDocument();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(JSON.parse(post.body!)).toMatchObject({ start: '2099-12-15T04:30:00.000Z', end: '2099-12-15T05:30:00.000Z' });
  });

  it('HR sees the interviewer filter and the All slots title', async () => {
    authState.role = 'HR';
    try {
      render(
        <MemoryRouter initialEntries={['/availability']}>
          <AvailabilityPage />
        </MemoryRouter>,
      );
      expect(screen.getByRole('heading', { name: 'All slots' })).toBeInTheDocument();
      await waitFor(() => expect(screen.getByLabelText('Interviewer filter')).toBeInTheDocument());
      expect(screen.getByRole('grid', { name: 'Week calendar' })).toBeInTheDocument();
    } finally {
      authState.role = 'INTERVIEWER';
    }
  });
});
