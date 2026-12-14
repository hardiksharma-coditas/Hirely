// Clock abstraction. ALL code must take "now" from clock.now() — never `new Date()` / Date.now()
// for business logic — so tests and the V3 check can shift time (e.g. forward 15 days).

let offsetMs = Number(process.env.CLOCK_OFFSET_MS ?? 0) || 0;
let frozenAt: number | null = null;

export const clock = {
  /** Current instant (system time + offset, or the frozen instant). */
  now(): Date {
    return new Date(frozenAt ?? Date.now() + offsetMs);
  },
  /** Current instant as an ISO-8601 UTC string (the DB timestamp format). */
  nowIso(): string {
    return this.now().toISOString();
  },
  /** Freeze time at an instant (tests). */
  set(at: Date | string | number): void {
    frozenAt = new Date(at).getTime();
  },
  /** Move time forward (or back with a negative value). Works frozen or running. */
  advance(ms: number): void {
    if (frozenAt !== null) frozenAt += ms;
    else offsetMs += ms;
  },
  advanceMinutes(min: number): void {
    this.advance(min * 60_000);
  },
  advanceDays(days: number): void {
    this.advance(days * 86_400_000);
  },
  /** Back to real time with no offset. */
  reset(): void {
    frozenAt = null;
    offsetMs = 0;
  },
  /** Current offset from the real clock in ms (for the dev clock endpoint). */
  offset(): number {
    return frozenAt !== null ? frozenAt - Date.now() : offsetMs;
  },
};

export type Clock = typeof clock;
