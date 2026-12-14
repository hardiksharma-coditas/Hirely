// iCalendar (.ics) builder for interview invites (spec 06 §5.3, decision O4).
// UID is stable per round (round-{id}@{domain}) so calendars update the same event; SEQUENCE comes
// from interview_rounds.calendar_sequence. ATTENDEE is the recipient only.

export interface IcsSpec {
  method: 'REQUEST' | 'CANCEL';
  uid: string;
  sequence: number;
  startAt: string;
  endAt: string;
  summary: string;
  location: string;
  description?: string;
}

export interface IcsPeople {
  organizer: { address: string; name: string };
  attendee: { address: string; name?: string };
  now: Date;
}

const utc = (d: Date | string) =>
  new Date(d)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

/** RFC 5545 TEXT escaping. */
function esc(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** Fold lines longer than 75 octets (continuation lines start with a space). */
function fold(line: string): string {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let curLen = 0;
  for (const ch of line) {
    const len = Buffer.byteLength(ch, 'utf8');
    const limit = out.length === 0 ? 75 : 74;
    if (curLen + len > limit) {
      out.push(cur);
      cur = '';
      curLen = 0;
    }
    cur += ch;
    curLen += len;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const cn = (name: string) => `"${name.replace(/"/g, "'")}"`;

export function buildIcs(spec: IcsSpec, people: IcsPeople): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//Campus Interviews//Interview Scheduling//EN',
    'VERSION:2.0',
    'CALSCALE:GREGORIAN',
    `METHOD:${spec.method}`,
    'BEGIN:VEVENT',
    `UID:${spec.uid}`,
    `SEQUENCE:${spec.sequence}`,
    `DTSTAMP:${utc(people.now)}`,
    `DTSTART:${utc(spec.startAt)}`,
    `DTEND:${utc(spec.endAt)}`,
    `SUMMARY:${esc(spec.summary)}`,
    `LOCATION:${esc(spec.location)}`,
    ...(spec.description ? [`DESCRIPTION:${esc(spec.description)}`] : []),
    `ORGANIZER;CN=${cn(people.organizer.name)}:mailto:${people.organizer.address}`,
    `ATTENDEE;${people.attendee.name ? `CN=${cn(people.attendee.name)};` : ''}ROLE=REQ-PARTICIPANT;RSVP=FALSE:mailto:${people.attendee.address}`,
    `STATUS:${spec.method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
    'TRANSP:OPAQUE',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}

/** Domain used in UIDs, from the app base URL. */
export function appDomain(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname || 'localhost';
  } catch {
    return 'localhost';
  }
}
