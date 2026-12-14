// Campus-time helpers for the availability screens. All input is campus-local wall-clock time; the
// API gets UTC instants. Pure functions (unit-tested).
import { campusDate, campusDayRange, zonedParts, zonedTimeToUtc } from '../../../../shared/time';

const pad = (n: number) => String(n).padStart(2, '0');

/** Add days to a 'YYYY-MM-DD' date. */
export function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

/** Monday of the week containing ymd. */
export function startOfWeek(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sun
  return addDays(ymd, dow === 0 ? -6 : 1 - dow);
}

/** Campus-local 'YYYY-MM-DD' + 'HH:mm' → UTC ISO. Returns null for a wall-clock time that doesn't exist (DST gap) or bad input. */
export function localToIso(ymd: string, hhmm: string, tz: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const d = zonedTimeToUtc(`${ymd}T${hhmm}`, tz);
  if (Number.isNaN(d.getTime())) return null;
  const p = zonedParts(d, tz);
  if (`${p.year}-${pad(p.month)}-${pad(p.day)}` !== ymd || `${pad(p.hour)}:${pad(p.minute)}` !== hhmm) return null;
  return d.toISOString();
}

/** 'HH:mm' campus time of an instant. */
export function localTime(iso: string, tz: string): string {
  const p = zonedParts(iso, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** Minutes since campus midnight. */
export function minutesOfDay(iso: string, tz: string): number {
  const p = zonedParts(iso, tz);
  return p.hour * 60 + p.minute;
}

export function minutesToHhmm(min: number): string {
  return `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
}

export function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function snap(min: number, step = 15): number {
  return Math.floor(min / step) * step;
}

export function todayCampus(tz: string, now = new Date()): string {
  return campusDate(now, tz);
}

export { campusDate, campusDayRange };

export type RangePreset = 'today' | 'week' | 'next7' | 'custom';

/** Resolve a date preset to inclusive campus dates [from, to]. */
export function presetRange(preset: RangePreset, today: string, custom?: { from?: string; to?: string }): { from: string; to: string } {
  switch (preset) {
    case 'today':
      return { from: today, to: today };
    case 'week': {
      const mon = startOfWeek(today);
      return { from: mon, to: addDays(mon, 6) };
    }
    case 'custom':
      return { from: custom?.from || today, to: custom?.to || custom?.from || addDays(today, 7) };
    case 'next7':
    default:
      return { from: today, to: addDays(today, 7) };
  }
}

/** Split [startHhmm, endHhmm) into back-to-back slots of `length` minutes (a trailing remainder is dropped). */
export function splitRange(startHhmm: string, endHhmm: string, length: number): Array<{ start: string; end: string }> {
  const out: Array<{ start: string; end: string }> = [];
  const s = hhmmToMinutes(startHhmm);
  const e = hhmmToMinutes(endHhmm);
  if (!(length > 0) || e <= s) return out;
  for (let t = s; t + length <= e && out.length < 50; t += length) out.push({ start: minutesToHhmm(t), end: minutesToHhmm(t + length) });
  return out;
}

export function durationLabel(startIso: string, endIso: string): string {
  const min = Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 60000);
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
}
