import { describe, expect, it } from 'vitest';
import { normaliseAlerts, type VisitItem } from '../api';
import { classifyCameraError } from '../CameraCapture';
import { fitWithin } from '../image';
import { dayAndTime, formatDuration, hhmm, isOverstay, minutesSince, skewFrom } from '../time';
import { sortDone, withLiveOverstay } from '../VisitsPage';

const TZ = 'Asia/Kolkata';

describe('time helpers', () => {
  it('corrects device clock skew (E16)', () => {
    const device = Date.parse('2026-12-14T01:00:00Z'); // device 3 h behind
    const skew = skewFrom('2026-12-14T04:00:00Z', device);
    expect(skew).toBe(3 * 3_600_000);
    expect(minutesSince('2026-12-14T03:45:00Z', skew, device)).toBe(15);
    expect(isOverstay('2026-12-14T03:46:00Z', 15, skew, device)).toBe(false);
    expect(isOverstay('2026-12-14T03:45:00Z', 15, skew, device)).toBe(true);
    expect(minutesSince(null, 0)).toBeNull();
  });
  it('formats campus-local times', () => {
    expect(hhmm('2026-12-14T04:32:00Z', TZ)).toBe('10:02');
    const now = Date.parse('2026-12-14T06:00:00Z');
    expect(dayAndTime('2026-12-14T04:32:00Z', TZ, now)).toBe('10:02');
    expect(dayAndTime('2026-12-13T11:10:00Z', TZ, now)).toBe('yesterday 16:40');
    expect(formatDuration(22)).toBe('22 min');
    expect(formatDuration(125)).toBe('2 h 5 min');
  });
});

describe('overstay recomputation between polls (AC12)', () => {
  const base: VisitItem = {
    visitId: 'v1', candidateId: 'c1', name: 'A', position: 'P', thumbnailUrl: null, thumbnailPurged: false,
    checkInAt: '2026-12-14T03:00:00Z', checkedInByName: 'G', derivedState: 'INTERVIEW_COMPLETE', interviewComplete: true,
    completedAt: '2026-12-14T04:00:00Z', completionClockStart: '2026-12-14T04:00:00Z', minutesSinceCompletion: 14,
    overstay: false, overstayAlertSentAt: null, currentOrNextRound: null, roundsToday: [],
  };
  it('turns red at the threshold without a server refresh', () => {
    const at14 = Date.parse('2026-12-14T04:14:30Z');
    expect(withLiveOverstay([base], 15, 0, at14)[0]).toMatchObject({ liveMinutesSinceCompletion: 14, liveOverstay: false });
    const at15 = Date.parse('2026-12-14T04:15:00Z');
    expect(withLiveOverstay([base], 15, 0, at15)[0]).toMatchObject({ liveMinutesSinceCompletion: 15, liveOverstay: true });
  });
  it('never flags incomplete visits; sorts overstays first', () => {
    const open = { ...base, visitId: 'v2', interviewComplete: false, completedAt: null, completionClockStart: null };
    const later = { ...base, visitId: 'v3', completionClockStart: '2026-12-14T04:10:00Z' };
    const now = Date.parse('2026-12-14T04:20:00Z');
    const rows = withLiveOverstay([later, base, open], 15, 0, now);
    expect(rows.find((r) => r.visitId === 'v2')!.liveOverstay).toBe(false);
    expect(sortDone(rows.filter((r) => r.interviewComplete)).map((r) => r.visitId)).toEqual(['v1', 'v3']);
  });
});

describe('misc', () => {
  it('downscale keeps aspect and never upscales', () => {
    expect(fitWithin(4000, 3000)).toEqual({ width: 1600, height: 1200 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(1200, 3200)).toEqual({ width: 600, height: 1600 });
  });
  it('classifies getUserMedia errors', () => {
    expect(classifyCameraError({ name: 'NotAllowedError' })).toBe('denied');
    expect(classifyCameraError({ name: 'NotFoundError' })).toBe('no-camera');
    expect(classifyCameraError({ name: 'NotReadableError' })).toBe('in-use');
    expect(classifyCameraError(new Error('x'))).toBe('other');
  });
  it('normalises the M6 alert feed (snake or camel case)', () => {
    expect(normaliseAlerts({ items: [{ id: 'a1', title: 'Overstay', campus_visit_id: 'v1', data: { candidate_name: 'Asha', minutes_since_completion: 22 }, created_at: 't' }] })).toEqual([
      { id: 'a1', visitId: 'v1', candidateName: 'Asha', title: 'Overstay', body: null, minutesSinceCompletion: 22, createdAt: 't' },
    ]);
    expect(normaliseAlerts([{ id: 'a2', visitId: 'v2', candidateName: 'B', createdAt: 'x' }])[0]).toMatchObject({ visitId: 'v2', title: 'Overstay alert' });
    expect(normaliseAlerts(null)).toEqual([]);
  });
});
