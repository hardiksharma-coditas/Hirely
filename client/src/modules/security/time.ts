// Time helpers for the security desk: device-clock skew correction (spec 05 §5.7) and campus-local display.

/** serverTime − device time, in ms. Add it to Date.now() to get "server now". */
export function skewFrom(serverTime: string, deviceNow = Date.now()): number {
  const t = Date.parse(serverTime);
  return Number.isNaN(t) ? 0 : t - deviceNow;
}

export function serverNow(skewMs: number, deviceNow = Date.now()): number {
  return deviceNow + skewMs;
}

/** Whole minutes elapsed since an ISO instant, using the corrected clock. Never negative. */
export function minutesSince(iso: string | null, skewMs: number, deviceNow = Date.now()): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((serverNow(skewMs, deviceNow) - t) / 60_000));
}

/** Client-side re-evaluation of the overstay flag between polls (spec 05 §6.6). */
export function isOverstay(clockStart: string | null, thresholdMinutes: number, skewMs: number, deviceNow = Date.now()): boolean {
  const m = minutesSince(clockStart, skewMs, deviceNow);
  return m !== null && m >= thresholdMinutes;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = tz + JSON.stringify(opts);
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...opts });
    fmtCache.set(key, f);
  }
  return f;
}

/** "10:02" in the campus timezone. */
export function hhmm(iso: string | null | undefined, tz: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return fmt(tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

/** Campus-local YYYY-MM-DD. */
export function ymd(iso: string | number | Date, tz: string): string {
  const parts = fmt(tz, { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** "10:02", "yesterday 16:40" or "12 Dec 16:40" relative to the (corrected) campus day (E7). */
export function dayAndTime(iso: string, tz: string, nowMs: number): string {
  const day = ymd(iso, tz);
  const today = ymd(nowMs, tz);
  const yesterday = ymd(nowMs - 86_400_000, tz);
  if (day === today) return hhmm(iso, tz);
  if (day === yesterday) return `yesterday ${hhmm(iso, tz)}`;
  return `${fmt(tz, { day: 'numeric', month: 'short' }).format(new Date(iso))} ${hhmm(iso, tz)}`;
}

export function formatDuration(minutes: number | null): string {
  if (minutes === null) return '—';
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}
