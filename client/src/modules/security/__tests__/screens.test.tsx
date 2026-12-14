import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../../../core/auth';
import type { VerifyContext } from '../api';
import { __resetSecurityStores } from '../hooks';
import { TodayPage } from '../TodayPage';
import { VerifyPage } from '../VerifyPage';

// jsdom has no canvas / createImageBitmap: process uploads as-is.
vi.mock('../image', async (orig) => {
  const real = await orig<typeof import('../image')>();
  return { ...real, processImageFile: async (f: Blob) => new Blob([await f.arrayBuffer()], { type: 'image/jpeg' }) };
});

const ME = {
  user: { id: 'g1', name: 'Guard One', email: 'g@example.test', role: 'SECURITY' },
  permissions: ['security.search', 'security.verify', 'campus.lists', 'campus.checkout'],
  mustChangePassword: false,
  csrfToken: 'csrf',
  landingPath: '/security',
  config: { campusTimezone: 'Asia/Kolkata', campusName: 'Campus', serverTime: '2026-12-14T04:00:00Z' },
};

const CTX: VerifyContext = {
  serverTime: '2026-12-14T04:00:00Z',
  candidate: { id: 'c1', name: 'Asha Rao', position: 'Backend Engineer', phoneMasked: '******4321', derivedState: 'SCHEDULED' },
  roundsToday: [{ roundId: 'r1', roundNumber: 1, start: '2026-12-14T04:30:00Z', end: '2026-12-14T05:15:00Z', interviewerName: 'R. Iyer', status: 'SCHEDULED' }],
  registered: {
    photo: { url: '/api/files/p', purged: false, purgedAt: null, missing: false, mimeType: 'image/png' },
    idDocument: { url: '/api/files/i', purged: false, purgedAt: null, missing: false, mimeType: 'image/png', type: 'AADHAAR', typeOther: null },
  },
  verificationsToday: [],
  openVisit: null,
  eligibility: { canApprove: true, canReject: true, blockers: [], warnings: [] },
};

type Call = { url: string; init?: RequestInit };
let calls: Call[];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function mockFetch(routes: (url: string, init?: RequestInit) => Response | undefined) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.startsWith('/api/auth/me')) return json(ME);
      if (url.startsWith('/api/alerts')) return json({ error: { code: 'NOT_FOUND', message: 'nope' } }, 404);
      if (url.startsWith('/api/security/visits')) return json({ serverTime: ME.config.serverTime, overstayThresholdMinutes: 15, counts: { onCampus: 0, doneStillOnCampus: 0, overstay: 0 }, items: [] });
      return routes(url, init) ?? json({ error: { code: 'NOT_FOUND', message: url } }, 404);
    }),
  );
}

function renderAt(path: string) {
  return render(
    <AuthProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/security" element={<TodayPage />} />
          <Route path="/security/verify/:candidateId" element={<VerifyPage />} />
        </Routes>
      </MemoryRouter>
    </AuthProvider>,
  );
}

beforeEach(() => {
  __resetSecurityStores();
  URL.createObjectURL = vi.fn(() => `blob:${Math.random()}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Today screen (T5.1)', () => {
  it('lists today’s candidates with the right action and shows the empty state', async () => {
    mockFetch((url) => {
      if (url.startsWith('/api/security/candidates/today')) {
        if (url.includes('q=zz')) return json({ serverTime: ME.config.serverTime, items: [] });
        return json({
          serverTime: ME.config.serverTime,
          items: [
            { candidateId: 'c1', name: 'Asha Rao', position: 'Backend Engineer', phoneMasked: '******4321', derivedState: 'SCHEDULED', rounds: CTX.roundsToday, firstRoundStart: CTX.roundsToday[0].start, openVisitId: null, lastVerification: null, thumbnailUrl: null, thumbnailPurged: false },
            { candidateId: 'c2', name: 'Vikram S', position: 'QA', phoneMasked: '******1111', derivedState: 'REJECTED_AT_GATE', rounds: [], firstRoundStart: null, openVisitId: null, lastVerification: { decision: 'REJECTED', reasonCode: 'FACE_MISMATCH', at: '2026-12-14T04:22:00Z' }, thumbnailUrl: null, thumbnailPurged: false },
          ],
        });
      }
    });
    renderAt('/security');
    expect(await screen.findByText('Asha Rao')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Verify ›' })).toHaveAttribute('href', '/security/verify/c1');
    expect(screen.getByRole('link', { name: 'Re-verify ›' })).toHaveAttribute('href', '/security/verify/c2');
    expect(screen.getByText(/Rejected 09:52/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search today's candidates"), { target: { value: 'zz' } });
    expect(await screen.findByText(/No scheduled candidate matches/)).toBeInTheDocument();
  });
});

describe('Verify screen (T5.2–T5.4, T5.8)', () => {
  it('camera denied → fallback panel → upload path → approve sends multipart with Idempotency-Key (AC15)', async () => {
    let submitted: Call | null = null;
    mockFetch((url, init) => {
      if (url.endsWith('/verify-context')) return json(CTX);
      if (url.endsWith('/verifications') && init?.method === 'POST') {
        submitted = { url, init };
        return json({ verification: { id: 'v1', decision: 'APPROVED', reasonCode: null, reason: null, at: CTX.serverTime, guardId: 'g1' }, campusVisit: { id: 'visit1', checkInAt: CTX.serverTime }, derivedState: 'CHECKED_IN' }, 201);
      }
      if (url.startsWith('/api/security/candidates/today')) return json({ serverTime: CTX.serverTime, items: [] });
    });
    const getUserMedia = vi.fn(async () => {
      throw Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    });
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });

    renderAt('/security/verify/c1');
    expect(await screen.findByText('Registered by HR')).toBeInTheDocument();
    expect(screen.getByAltText('Registered photo')).toHaveAttribute('src', '/api/files/p');
    const approve = screen.getByRole('button', { name: 'Approve ✓' });
    expect(approve).toBeDisabled();

    fireEvent.click(screen.getAllByRole('button', { name: /Take/ })[0]);
    expect(await screen.findByText('Camera access is blocked for this site.')).toBeInTheDocument();
    expect(screen.getByText(/Chrome \(Android\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use phone camera app' })).toBeInTheDocument();

    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'p.png', { type: 'image/png' });
    await act(async () => {
      fireEvent.change(screen.getByTestId('upload-live'), { target: { files: [png] } });
    });
    await act(async () => {
      fireEvent.change(screen.getByTestId('upload-id'), { target: { files: [png] } });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve ✓' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Approve ✓' }));
    expect(await screen.findByText('Approve Asha Rao and check in now?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & check in' }));
    expect(await screen.findByText(/Asha Rao checked in at 09:30/)).toBeInTheDocument();
    expect(submitted).not.toBeNull();
    const s = submitted as unknown as Call;
    const headers = s.init!.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toMatch(/.{8,}/);
    const fd = s.init!.body as FormData;
    expect(fd.get('decision')).toBe('APPROVED');
    expect(fd.get('livePhoto')).toBeInstanceOf(Blob);
    expect(fd.get('idPhoto')).toBeInstanceOf(Blob);
  });

  it('blockers replace approve; reject sheet requires text for OTHER and allows NO_ID with only the live photo', async () => {
    let body: FormData | null = null;
    mockFetch((url, init) => {
      if (url.endsWith('/verify-context')) {
        return json({
          ...CTX,
          registered: { ...CTX.registered, photo: { url: null, purged: true, purgedAt: '2026-12-01T00:00:00Z', missing: false, mimeType: 'image/png' } },
          eligibility: { canApprove: false, canReject: true, blockers: ['REGISTERED_PHOTO_MISSING'], warnings: [] },
        });
      }
      if (url.endsWith('/verifications')) {
        body = init!.body as FormData;
        return json({ verification: { id: 'v1', decision: 'REJECTED', reasonCode: 'NO_ID_PRESENTED', reason: null, at: CTX.serverTime, guardId: 'g1' }, campusVisit: null, derivedState: 'REJECTED_AT_GATE' }, 201);
      }
      if (url.startsWith('/api/security/candidates/today')) return json({ serverTime: CTX.serverTime, items: [] });
    });
    renderAt('/security/verify/c1');
    expect(await screen.findByText(/Registered photo is no longer available/)).toBeInTheDocument();
    expect(screen.getByText(/removed under the retention policy/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve ✓' })).toBeDisabled();
    const png = new File([new Uint8Array([1, 2, 3])], 'p.png', { type: 'image/png' });
    await act(async () => {
      fireEvent.change(screen.getByTestId('upload-live'), { target: { files: [png] } });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    fireEvent.click(screen.getByLabelText('Other'));
    const confirm = screen.getByRole('button', { name: 'Confirm reject' });
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByLabelText('No ID presented'));
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(await screen.findByText(/rejected, HR notified/)).toBeInTheDocument();
    expect(body!.get('reasonCode')).toBe('NO_ID_PRESENTED');
    expect(body!.get('idPhoto')).toBeNull();
  });
});
