import { describe, expect, it } from 'vitest';
import { addDays, localToIso, localTime, presetRange, splitRange, startOfWeek } from '../slotTime';
import { rangeToIso } from '../CreateSlotDialog';

const TZ = 'Asia/Kolkata';

describe('slotTime', () => {
  it('converts campus wall-clock time to the correct UTC instant', () => {
    expect(localToIso('2026-12-15', '10:00', TZ)).toBe('2026-12-15T04:30:00.000Z');
    expect(localTime('2026-12-15T04:30:00.000Z', TZ)).toBe('10:00');
  });

  it('rejects a wall-clock time that does not exist (DST gap)', () => {
    expect(localToIso('2026-03-29', '01:30', 'Europe/London')).toBeNull();
    expect(localToIso('2026-03-29', '02:30', 'Europe/London')).toBe('2026-03-29T01:30:00.000Z');
  });

  it('end 00:00 means midnight at the end of the day', () => {
    expect(rangeToIso('2026-12-15', '23:00', '00:00', TZ)).toEqual({ start: '2026-12-15T17:30:00.000Z', end: '2026-12-15T18:30:00.000Z' });
  });

  it('splits a range into back-to-back slots', () => {
    expect(splitRange('10:00', '13:00', 60)).toEqual([
      { start: '10:00', end: '11:00' },
      { start: '11:00', end: '12:00' },
      { start: '12:00', end: '13:00' },
    ]);
    expect(splitRange('10:00', '11:40', 45)).toHaveLength(2);
    expect(splitRange('10:00', '09:00', 30)).toEqual([]);
  });

  it('week and preset helpers', () => {
    expect(startOfWeek('2026-12-17')).toBe('2026-12-14'); // Thu → Mon
    expect(startOfWeek('2026-12-20')).toBe('2026-12-14'); // Sun → Mon
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(presetRange('next7', '2026-12-14')).toEqual({ from: '2026-12-14', to: '2026-12-21' });
    expect(presetRange('today', '2026-12-14')).toEqual({ from: '2026-12-14', to: '2026-12-14' });
    expect(presetRange('week', '2026-12-17')).toEqual({ from: '2026-12-14', to: '2026-12-20' });
  });
});
