// M3 UI tests: consent panel placement / Save gating (spec 03 AC17) and "slot just taken" handling.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../../../core/auth';
import { CandidateCreatePage } from '../CandidateFormPage';
import { SlotPicker } from '../SlotPicker';

type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown } | undefined;

function mockFetch(handler: Handler) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const r = handler(url, init) ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: 'nf' } } };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const ME = {
  user: { id: 'u1', name: 'Hana HR', email: 'hr@example.test', role: 'HR' },
  permissions: ['candidates.manage', 'rounds.schedule'],
  mustChangePassword: false,
  csrfToken: 'csrf',
  landingPath: '/hr',
  config: { campusTimezone: 'Asia/Kolkata', campusName: 'Main', serverTime: new Date().toISOString() },
};

beforeEach(() => {
  vi.restoreAllMocks();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CandidateCreatePage consent gating (AC17)', () => {
  it('shows the consent panel above the uploads and keeps Save disabled until consent is given', async () => {
    mockFetch((url) => (url.includes('/consent-text/current') ? { body: { version: '2026-12-v1', text: 'Notice under the Digital Personal Data Protection Act, 2023.' } } : undefined));
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <CandidateCreatePage />
      </MemoryRouter>,
    );
    await screen.findByText(/Digital Personal Data Protection Act/);
    const panel = screen.getByTestId('consent-panel');
    const photo = screen.getByLabelText('Photo') as HTMLInputElement;
    const idDoc = screen.getByLabelText('ID document') as HTMLInputElement;
    expect(panel.compareDocumentPosition(photo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.compareDocumentPosition(idDoc) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    expect(photo).toBeDisabled();
    expect(idDoc).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: /I confirm the candidate has read this notice/ }));
    expect(photo).toBeDisabled(); // method still missing
    await user.selectOptions(screen.getByRole('combobox', { name: /How was consent obtained/ }), 'WRITTEN');
    expect(photo).toBeEnabled();
    expect(save).toBeDisabled(); // files not chosen yet

    await user.upload(photo, new File([new Uint8Array([0x89, 0x50])], 'p.png', { type: 'image/png' }));
    await user.upload(idDoc, new File([new Uint8Array([0x25, 0x50])], 'id.pdf', { type: 'application/pdf' }));
    expect(save).toBeEnabled();

    await user.click(screen.getByRole('checkbox', { name: /I confirm the candidate has read this notice/ }));
    expect(save).toBeDisabled();
  });

  it('rejects a wrong file type on the client', async () => {
    mockFetch((url) => (url.includes('/consent-text/current') ? { body: { version: 'v', text: 'Notice text' } } : undefined));
    const user = userEvent.setup({ applyAccept: false });
    render(
      <MemoryRouter>
        <CandidateCreatePage />
      </MemoryRouter>,
    );
    await screen.findByText('Notice text');
    await user.click(screen.getByRole('checkbox', { name: /I confirm/ }));
    await user.selectOptions(screen.getByRole('combobox', { name: /How was consent obtained/ }), 'EMAIL');
    await user.upload(screen.getByLabelText('Photo'), new File(['GIF89a'], 'a.gif', { type: 'image/gif' }));
    expect(await screen.findByText(/Unsupported file type/)).toBeInTheDocument();
  });
});

describe('SlotPicker', () => {
  it('refreshes and tells HR when the chosen slot was just taken', async () => {
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const end = new Date(Date.now() + 86_400_000 + 45 * 60_000).toISOString();
    let listCalls = 0;
    mockFetch((url, init) => {
      if (url.includes('/auth/me')) return { body: ME };
      if (url.includes('/slots/bookable')) {
        listCalls++;
        return { body: listCalls === 1 ? [{ slotId: 's1', interviewer: { id: 'i1', name: 'Ivy' }, start, end }] : [] };
      }
      if (url.includes('/rounds') && init?.method === 'POST') {
        return { status: 409, body: { error: { code: 'SLOT_NOT_AVAILABLE', message: 'This slot was just taken — pick another.' } } };
      }
      return undefined;
    });
    const user = userEvent.setup();
    const onDone = vi.fn();
    render(
      <AuthProvider>
        <MemoryRouter>
          <SlotPicker candidateId="c1" mode="book" nextRoundNumber={1} onClose={() => {}} onDone={onDone} />
        </MemoryRouter>
      </AuthProvider>,
    );
    await user.click(await screen.findByRole('button', { name: /Ivy/ }));
    expect(screen.getByText(/The candidate and the interviewer will be emailed/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirm booking' }));
    expect(await screen.findByText('This slot was just taken — pick another.')).toBeInTheDocument();
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
    expect(onDone).not.toHaveBeenCalled();
  });
});
