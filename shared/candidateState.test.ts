import { describe, expect, it } from 'vitest';
import { computeOverstay, deriveCandidateState, type RoundInput, type VisitInput } from './candidateState';

const T = (min: number) => new Date(Date.UTC(2026, 11, 14, 4, 0) + min * 60_000).toISOString(); // 09:30 IST + min
const NOW = T(600);
let n = 0;
const round = (p: Partial<RoundInput>): RoundInput => ({
  id: `r${++n}`,
  roundNumber: n,
  status: 'SCHEDULED',
  result: null,
  completedAt: null,
  slotStartAt: T(0),
  ...p,
});
const visit = (inMin: number, outMin: number | null = null): VisitInput => ({
  id: `v${inMin}`,
  checkedInAt: T(inMin),
  checkedOutAt: outMin === null ? null : T(outMin),
});

describe('deriveCandidateState — completion rules (spec 00 §4.3, spec 04 §6.3)', () => {
  it('FAIL in round 1 of 3 → complete at round 1 completedAt, REJECTED_MIDWAY', () => {
    const r = deriveCandidateState({
      rounds: [round({ status: 'COMPLETED', result: 'FAIL', completedAt: T(60) }), round({}), round({})],
      verifications: [],
      visits: [visit(0)],
      now: NOW,
    });
    expect(r.complete).toBe(true);
    expect(r.completionReason).toBe('REJECTED_MIDWAY');
    expect(r.interviewCompletedAt).toBe(T(60));
    expect(r.state).toBe('INTERVIEW_COMPLETE');
  });

  it('all rounds done → complete at max completedAt, LAST_ROUND_DONE', () => {
    const r = deriveCandidateState({
      rounds: [round({ status: 'COMPLETED', result: 'PASS', completedAt: T(60) }), round({ status: 'COMPLETED', result: 'PASS', completedAt: T(120) })],
      verifications: [],
      visits: [visit(0)],
      now: NOW,
    });
    expect(r.completionReason).toBe('LAST_ROUND_DONE');
    expect(r.interviewCompletedAt).toBe(T(120));
    expect(r.roundsDone).toBe(2);
  });

  it('HOLD counts as done; HOLD on round 1 of 2 is not complete', () => {
    const hold = round({ status: 'COMPLETED', result: 'HOLD', completedAt: T(60) });
    expect(deriveCandidateState({ rounds: [hold], verifications: [], visits: [visit(0)], now: NOW }).complete).toBe(true);
    expect(deriveCandidateState({ rounds: [hold, round({})], verifications: [], visits: [visit(0)], now: NOW }).complete).toBe(false);
  });

  it('cancelled rounds are ignored', () => {
    const r = deriveCandidateState({
      rounds: [round({ status: 'COMPLETED', result: 'PASS', completedAt: T(60) }), round({ status: 'CANCELLED' })],
      verifications: [],
      visits: [visit(0)],
      now: NOW,
    });
    expect(r.complete).toBe(true);
    expect(r.roundsTotal).toBe(1);
  });

  it('sticky mode: keeps the previous timestamp; a new completion gets `now`; reopening clears it', () => {
    const done = [round({ status: 'COMPLETED', result: 'PASS', completedAt: T(60) })];
    expect(deriveCandidateState({ rounds: done, verifications: [], visits: [], now: NOW, previous: { interviewCompletedAt: T(70) } }).interviewCompletedAt).toBe(T(70));
    expect(deriveCandidateState({ rounds: done, verifications: [], visits: [], now: NOW, previous: { interviewCompletedAt: null } }).interviewCompletedAt).toBe(NOW);
    const reopened = deriveCandidateState({ rounds: [...done, round({})], verifications: [], visits: [visit(0)], now: NOW, previous: { interviewCompletedAt: T(70) } });
    expect(reopened.complete).toBe(false);
    expect(reopened.interviewCompletedAt).toBeNull();
    expect(reopened.state).toBe('CHECKED_IN');
  });
});

describe('deriveCandidateState — state rules (spec 00 §4.4)', () => {
  it('no rounds → UNSCHEDULED', () => {
    expect(deriveCandidateState({ rounds: [], verifications: [], visits: [], now: NOW }).state).toBe('UNSCHEDULED');
  });
  it('live rounds, no visit → SCHEDULED', () => {
    expect(deriveCandidateState({ rounds: [round({})], verifications: [], visits: [], now: NOW }).state).toBe('SCHEDULED');
  });
  it('open visit, rounds pending → CHECKED_IN', () => {
    const r = deriveCandidateState({ rounds: [round({})], verifications: [], visits: [visit(0)], now: NOW });
    expect(r.state).toBe('CHECKED_IN');
    expect(r.onCampus).toBe(true);
  });
  it('complete and checked out → CHECKED_OUT', () => {
    const r = deriveCandidateState({ rounds: [round({ status: 'COMPLETED', result: 'PASS', completedAt: T(60) })], verifications: [], visits: [visit(0, 90)], now: NOW });
    expect(r.state).toBe('CHECKED_OUT');
    expect(r.onCampus).toBe(false);
  });
  it('check-out with rounds pending → SCHEDULED', () => {
    expect(deriveCandidateState({ rounds: [round({})], verifications: [], visits: [visit(0, 30)], now: NOW }).state).toBe('SCHEDULED');
  });
  it('rejected at gate → REJECTED_AT_GATE; a later approval → CHECKED_IN', () => {
    const rej = { id: 'x1', decision: 'REJECTED' as const, decidedAt: T(-10) };
    expect(deriveCandidateState({ rounds: [round({})], verifications: [rej], visits: [], now: NOW }).state).toBe('REJECTED_AT_GATE');
    const appr = { id: 'x2', decision: 'APPROVED' as const, decidedAt: T(5) };
    expect(deriveCandidateState({ rounds: [round({})], verifications: [rej, appr], visits: [visit(5)], now: NOW }).state).toBe('CHECKED_IN');
  });
  it('rejection is superseded by a booking on a later campus day', () => {
    const rej = { id: 'x1', decision: 'REJECTED' as const, decidedAt: T(-10) };
    const tomorrow = round({ slotStartAt: T(24 * 60) });
    expect(deriveCandidateState({ rounds: [tomorrow], verifications: [rej], visits: [], now: NOW, timezone: 'Asia/Kolkata' }).state).toBe('SCHEDULED');
  });
  it('all NO_SHOW and never visited → INTERVIEW_COMPLETE, on_campus=false', () => {
    const r = deriveCandidateState({ rounds: [round({ status: 'NO_SHOW', completedAt: T(60) }), round({ status: 'NO_SHOW', completedAt: T(90) })], verifications: [], visits: [], now: NOW });
    expect(r.state).toBe('INTERVIEW_COMPLETE');
    expect(r.onCampus).toBe(false);
    expect(r.overstay).toBeNull();
  });
});

describe('overstay clock (spec 00 §4.5, A5)', () => {
  it('uses max(completedAt, checkedInAt); 14 min → false, 15 min → true', () => {
    expect(computeOverstay({ interviewCompletedAt: T(0), checkedInAt: T(-30), now: T(14), thresholdMinutes: 15 }).overstay).toBe(false);
    expect(computeOverstay({ interviewCompletedAt: T(0), checkedInAt: T(-30), now: T(15), thresholdMinutes: 15 })).toEqual({ minutesSinceCompletion: 15, overstay: true });
    // checked in after completion → clock starts at check-in
    expect(computeOverstay({ interviewCompletedAt: T(0), checkedInAt: T(10), now: T(20), thresholdMinutes: 15 }).minutesSinceCompletion).toBe(10);
  });
  it('deriveCandidateState reports overstay for an on-campus complete candidate', () => {
    const r = deriveCandidateState({
      rounds: [round({ status: 'COMPLETED', result: 'PASS', completedAt: T(0) })],
      verifications: [],
      visits: [visit(-30)],
      now: T(16),
      overstayThresholdMinutes: 15,
    });
    expect(r.minutesSinceCompletion).toBe(16);
    expect(r.overstay).toBe(true);
  });
});
