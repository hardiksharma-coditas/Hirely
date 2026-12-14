// Rendering helpers for emails: campus-time formatting, HTML escaping, address masking.

const ZONE_LABELS: Record<string, string> = {
  'Asia/Kolkata': 'IST',
  'Asia/Calcutta': 'IST',
  UTC: 'UTC',
  'Etc/UTC': 'UTC',
};

/** Short zone label, e.g. 'IST' for Asia/Kolkata (falls back to Intl's short name). */
export function zoneLabel(tz: string, at: Date = new Date(0)): string {
  if (ZONE_LABELS[tz]) return ZONE_LABELS[tz];
  try {
    const part = new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'short' })
      .formatToParts(at)
      .find((p) => p.type === 'timeZoneName');
    return part?.value ?? tz;
  } catch {
    return tz;
  }
}

/** 'Tue 15 Dec 2026' in tz. */
export function formatDate(iso: string | Date, tz: string): string {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('weekday')} ${get('day')} ${get('month')} ${get('year')}`;
}

/** '10:30' (24 h) in tz. */
export function formatTime(iso: string | Date, tz: string): string {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('hour')}:${get('minute')}`;
}

/** 'Tue 15 Dec 2026, 10:30–11:15 IST'. */
export function formatRange(startIso: string, endIso: string, tz: string): string {
  return `${formatDate(startIso, tz)}, ${formatTime(startIso, tz)}–${formatTime(endIso, tz)} ${zoneLabel(tz, new Date(startIso))}`;
}

export function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 'ca***@example.test' — safe for audit details and logs. */
export function maskAddress(addr: string): string {
  const [local, domain] = addr.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 2)}***@${domain}`;
}

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
export function isValidAddress(addr: string | null | undefined): addr is string {
  return typeof addr === 'string' && addr.length <= 254 && EMAIL_RE.test(addr.trim());
}

/** Split a comma/semicolon/whitespace separated list of addresses. */
export function splitAddresses(v: string | null | undefined): string[] {
  if (!v) return [];
  return v
    .split(/[,;\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}
