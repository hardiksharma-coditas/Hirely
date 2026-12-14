import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OutcomeDialog } from '../OutcomeDialog';
import type { RoundDto } from '../api';

vi.mock('../../../core/auth', () => ({ useAuth: () => ({ timezone: 'Asia/Kolkata' }) }));

const round: RoundDto = {
  roundId: 'r1', roundNumber: 1, totalRounds: 3, otherScheduledRounds: 2, status: 'SCHEDULED', result: null,
  slot: { id: 's1', start: '2026-12-14T05:30:00Z', end: '2026-12-14T06:15:00Z' },
  candidate: { id: 'c1', name: 'A. Kumar', position: 'Backend Engineer', derivedState: 'SCHEDULED' },
  interviewerName: 'Me', feedback: null, noShowNote: null, outcomeRecordedAt: null, outcomeRecordedBy: null,
  lastCorrectedAt: null, cancelReasonCode: null, canRecordOutcome: true, canCorrect: false, correctableUntil: null, version: 1,
};

describe('OutcomeDialog', () => {
  it('requires a result and warns before a FAIL that ends the interviews', async () => {
    render(<OutcomeDialog mode="complete" round={round} remainingScheduled={2} onClose={() => {}} onDone={() => {}} />);
    expect(screen.getByRole('button', { name: 'Complete round' })).toBeDisabled();
    expect(screen.getByText('Candidate has not checked in at the gate.')).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('FAIL'));
    expect(screen.getByRole('alert')).toHaveTextContent('2 remaining round(s) will be cancelled');
    expect(screen.getByRole('button', { name: 'Fail and end interviews' })).toBeEnabled();
  });

  it('no-show on a checked-in candidate shows the gate warning', () => {
    render(
      <OutcomeDialog mode="no_show" round={{ ...round, candidate: { ...round.candidate, derivedState: 'CHECKED_IN' } }} remainingScheduled={2} onClose={() => {}} onDone={() => {}} />,
    );
    expect(screen.getByText(/The gate shows this candidate on campus/)).toBeInTheDocument();
  });

  it('correction needs a reason of at least 5 characters', async () => {
    render(
      <OutcomeDialog mode="correct" round={{ ...round, status: 'COMPLETED', result: 'PASS', canCorrect: true }} remainingScheduled={0} onClose={() => {}} onDone={() => {}} />,
    );
    const save = screen.getByRole('button', { name: 'Save correction' });
    expect(save).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Reason for change/), 'Typo fix');
    expect(save).toBeEnabled();
  });
});
