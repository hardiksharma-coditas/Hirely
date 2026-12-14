import { describe, expect, it, beforeEach } from 'vitest';
import { ApiError, audit, clock, db } from '../../../core';
import { fixtures, setupTestDb } from '../../../core/testing';
import { cancelFutureFreeSlotsForInterviewer, releaseSlot, reserveSlot } from '../service';

setupTestDb();

const NOW = '2026-12-14T03:00:00.000Z';

function caught(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error('expected an ApiError');
}

describe('slot reservation interface', () => {
  let hrId: string;
  let iv: string;
  beforeEach(() => {
    clock.set(NOW);
    hrId = fixtures.createUser({ role: 'HR' }).id;
    iv = fixtures.createUser({ role: 'INTERVIEWER' }).id;
  });

  it('reserveSlot books a FREE future slot (version + 1, SLOT_BOOKED audit)', () => {
    const s = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-15T04:30:00Z', durationMinutes: 60 });
    const out = reserveSlot(s.id, 'rnd-1', hrId);
    expect(out.status).toBe('BOOKED');
    expect(out.version).toBe(s.version + 1);
    const rows = audit.find({ action: 'SLOT_BOOKED', entityId: s.id });
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ roundId: 'rnd-1' });
  });

  it('reserveSlot rejects with the right reasons', () => {
    expect(caught(() => reserveSlot('nope', 'r', hrId)).code).toBe('SLOT_NOT_FOUND');

    const booked = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-15T04:30:00Z' });
    reserveSlot(booked.id, 'r1', hrId);
    const e1 = caught(() => reserveSlot(booked.id, 'r2', hrId));
    expect(e1.code).toBe('SLOT_NOT_AVAILABLE');
    expect(e1.status).toBe(409);
    expect(e1.details).toMatchObject({ reason: 'NOT_FREE' });

    const cancelled = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-16T04:30:00Z' });
    fixtures.cancelSlot(cancelled.id, hrId);
    expect(caught(() => reserveSlot(cancelled.id, 'r', hrId)).details).toMatchObject({ reason: 'NOT_FREE' });

    const past = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-14T02:00:00Z' });
    expect(caught(() => reserveSlot(past.id, 'r', hrId)).details).toMatchObject({ reason: 'IN_PAST' });

    const startingNow = fixtures.createSlot({ interviewerId: iv, startAt: NOW });
    expect(caught(() => reserveSlot(startingNow.id, 'r', hrId)).details).toMatchObject({ reason: 'IN_PAST' });

    const iv2 = fixtures.createUser({ role: 'INTERVIEWER', active: false }).id;
    const inactive = fixtures.createSlot({ interviewerId: iv2, startAt: '2026-12-15T04:30:00Z' });
    expect(caught(() => reserveSlot(inactive.id, 'r', hrId)).details).toMatchObject({ reason: 'INTERVIEWER_INACTIVE' });
  });

  it('exactly one of 10 concurrent reserveSlot calls succeeds (CAS)', async () => {
    const s = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-15T04:30:00Z' });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => Promise.resolve().then(() => db.transaction(() => reserveSlot(s.id, `r${i}`, hrId)))),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(9);
    for (const f of failed) expect((f.reason as ApiError).code).toBe('SLOT_NOT_AVAILABLE');
    expect(audit.find({ action: 'SLOT_BOOKED', entityId: s.id })).toHaveLength(1);
  });

  it('reserveSlot inside a caller transaction rolls back with it', () => {
    const s = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-15T04:30:00Z' });
    expect(() =>
      db.transaction(() => {
        reserveSlot(s.id, 'r', hrId);
        throw new Error('caller failed');
      }),
    ).toThrow('caller failed');
    expect(db.get<{ status: string }>('SELECT status FROM slots WHERE id = ?', [s.id])!.status).toBe('FREE');
    expect(audit.find({ action: 'SLOT_BOOKED', entityId: s.id })).toHaveLength(0);
  });

  it('releaseSlot frees a BOOKED slot and is idempotent', () => {
    const s = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-15T04:30:00Z' });
    reserveSlot(s.id, 'r', hrId);
    const freed = releaseSlot(s.id, 'r', hrId);
    expect(freed.status).toBe('FREE');
    expect(freed.version).toBe(s.version + 2);
    const again = releaseSlot(s.id, 'r', hrId);
    expect(again.status).toBe('FREE');
    expect(again.version).toBe(freed.version);
    expect(audit.find({ action: 'SLOT_RELEASED', entityId: s.id })).toHaveLength(1);
  });

  it('releaseSlot errors on missing or cancelled slots', () => {
    expect(caught(() => releaseSlot('nope', 'r', hrId)).code).toBe('SLOT_NOT_FOUND');
    const s = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-15T04:30:00Z' });
    fixtures.cancelSlot(s.id, hrId);
    expect(caught(() => releaseSlot(s.id, 'r', hrId)).code).toBe('SLOT_CANCELLED');
  });

  it('reschedule pattern: reserve(new) fails → nothing changes', () => {
    const oldS = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-15T04:30:00Z' });
    const newS = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-16T04:30:00Z' });
    reserveSlot(oldS.id, 'r', hrId);
    reserveSlot(newS.id, 'other', hrId);
    expect(() =>
      db.transaction(() => {
        reserveSlot(newS.id, 'r', hrId);
        releaseSlot(oldS.id, 'r', hrId);
      }),
    ).toThrow();
    expect(db.get<{ status: string }>('SELECT status FROM slots WHERE id = ?', [oldS.id])!.status).toBe('BOOKED');
  });

  it('cancelFutureFreeSlotsForInterviewer cancels only future FREE slots of that interviewer', () => {
    const other = fixtures.createUser({ role: 'INTERVIEWER' }).id;
    const f1 = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-15T04:30:00Z' });
    const f2 = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-16T04:30:00Z' });
    const booked = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-17T04:30:00Z' });
    reserveSlot(booked.id, 'r', hrId);
    const past = fixtures.createSlot({ interviewerId: iv, startAt: '2026-12-13T04:30:00Z' });
    const otherS = fixtures.createSlot({ interviewerId: other, startAt: '2026-12-15T04:30:00Z' });

    expect(cancelFutureFreeSlotsForInterviewer(iv, hrId)).toBe(2);
    const st = (id: string) => db.get<{ status: string }>('SELECT status FROM slots WHERE id = ?', [id])!.status;
    expect(st(f1.id)).toBe('CANCELLED');
    expect(st(f2.id)).toBe('CANCELLED');
    expect(st(booked.id)).toBe('BOOKED');
    expect(st(past.id)).toBe('FREE');
    expect(st(otherS.id)).toBe('FREE');
    expect(audit.find({ action: 'SLOT_CANCELLED' })).toHaveLength(2);
    expect(cancelFutureFreeSlotsForInterviewer(iv, hrId)).toBe(0);
  });
});
