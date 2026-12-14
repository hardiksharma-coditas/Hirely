// Small re-exports for the M4 tests.

import { clock, db, fixtures } from '../../../core';
export { clock, db, parseJson } from '../../../core';

/** Gate approval + check-in at the current clock time. */
export function recordVerificationFixture(candidateId: string, guardId: string) {
  return fixtures.recordVerification({ candidateId, guardId, decision: 'APPROVED' });
}

/**
 * Freeze the clock at `iso` and keep every test session alive (the session idle timeout would
 * otherwise log users out when a test jumps hours ahead).
 */
export function setTime(iso: string): void {
  clock.set(iso);
  db.run(`UPDATE sessions SET last_seen_at = ?, expires_at = ?`, [iso, new Date(new Date(iso).getTime() + 365 * 86_400_000).toISOString()]);
}
