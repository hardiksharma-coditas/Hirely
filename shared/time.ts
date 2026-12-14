// Timezone helpers built on Intl only (no dependency). All instants are stored and
// exchanged in UTC (ISO-8601 with 'Z'); the single campus timezone (Settings.campus_timezone,
// default Asia/Kolkata) is used for "today", day boundaries and display.

export const DEFAULT_CAMPUS_TIMEZONE = 'Asia/Kolkata';

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of an instant in a timezone. */
export function zonedParts(date: Date | string, tz: string): ZonedParts {
  const d = typeof date === 'string' ? new Date(date) : date;
  const out: Record<string, number> = {};
  for (const p of partsFormatter(tz).formatToParts(d)) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { year: out.year, month: out.month, day: out.day, hour: out.hour % 24, minute: out.minute, second: out.second };
}

/** Offset of tz from UTC at the given instant, in minutes (Asia/Kolkata → +330). */
export function tzOffsetMinutes(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Campus-local calendar date 'YYYY-MM-DD' of an instant. */
export function campusDate(date: Date | string, tz: string): string {
  const p = zonedParts(date, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/**
 * Convert a campus wall-clock time to a UTC instant.
 * `local` is 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm[:ss]' (no offset). Throws on a malformed value.
 */
export function zonedTimeToUtc(local: string, tz: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(local);
  if (!m) throw new Error(`Invalid local date-time: ${local}`);
  const [y, mo, d, h = '0', mi = '0', s = '0'] = m.slice(1);
  const guess = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  // Two passes handle DST transitions correctly for zones that have them.
  let ts = guess - tzOffsetMinutes(new Date(guess), tz) * 60000;
  ts = guess - tzOffsetMinutes(new Date(ts), tz) * 60000;
  return new Date(ts);
}

/** UTC bounds [start, end) of a campus-local day. `day` is a Date (its campus date is used) or 'YYYY-MM-DD'. */
export function campusDayRange(day: Date | string, tz: string): { start: Date; end: Date } {
  const ymd = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : campusDate(day, tz);
  const start = zonedTimeToUtc(ymd, tz);
  const [y, m, d] = ymd.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  const end = zonedTimeToUtc(`${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`, tz);
  return { start, end };
}

/** Is the instant on the same campus-local date as `now`? */
export function isSameCampusDay(a: Date | string, b: Date | string, tz: string): boolean {
  return campusDate(a, tz) === campusDate(b, tz);
}

/** Canonical DB/API timestamp format: ISO-8601 UTC with milliseconds and 'Z'. */
export function toIso(date: Date | string | number): string {
  return new Date(date).toISOString();
}

/** Display helpers (UI). Format agreed in spec 07 §7.4: "13 Dec 2026, 10:41". */
export function formatDateTime(date: Date | string, tz: string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}

export function formatTime(date: Date | string, tz: string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

export function formatDate(date: Date | string, tz: string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(d);
}

/** Short zone label, e.g. "IST" / "GMT+5:30". */
export function timezoneLabel(date: Date | string, tz: string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  const part = new Intl.DateTimeFormat('en-IN', { timeZone: tz, timeZoneName: 'short' })
    .formatToParts(d)
    .find((p) => p.type === 'timeZoneName');
  return part?.value ?? tz;
}

export function minutesBetween(from: Date | string, to: Date | string): number {
  return Math.floor((new Date(to).getTime() - new Date(from).getTime()) / 60000);
}
