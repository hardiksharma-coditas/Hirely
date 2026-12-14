// Recipient resolution for HR and security emails.

import { db, getSettings } from '../../core';
import { isValidAddress, splitAddresses } from './email/format';

export interface Recipient {
  address: string;
  userId: string | null;
  name?: string | null;
}

function dedupe(list: Recipient[]): Recipient[] {
  const seen = new Set<string>();
  const out: Recipient[] = [];
  for (const r of list) {
    const a = r.address.trim().toLowerCase();
    if (!a || seen.has(a)) continue;
    seen.add(a);
    out.push({ ...r, address: a });
  }
  return out;
}

function activeUsers(role: 'HR' | 'SECURITY'): Recipient[] {
  return db
    .all<{ id: string; email: string; name: string }>(`SELECT id, email, name FROM users WHERE role = ? AND active = 1 ORDER BY created_at`, [role])
    .map((u) => ({ address: u.email, userId: u.id, name: u.name }));
}

function userIdByEmail(address: string): string | null {
  return db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', [address.toLowerCase()])?.id ?? null;
}

/**
 * Gate rejection recipients (OQ-11): the HR user who created the candidate (if an active HR user),
 * plus the shared HR inbox list (Settings.hr_notification_emails) — or, when that is empty, every active HR user.
 */
export function hrRejectionRecipients(candidateId: string | null | undefined): Recipient[] {
  const out: Recipient[] = [];
  if (candidateId) {
    const creator = db.get<{ id: string; email: string; name: string }>(
      `SELECT u.id, u.email, u.name FROM candidates c JOIN users u ON u.id = c.created_by WHERE c.id = ? AND u.role = 'HR' AND u.active = 1`,
      [candidateId],
    );
    if (creator) out.push({ address: creator.email, userId: creator.id, name: creator.name });
  }
  const configured = getSettings().hrNotificationEmails.flatMap((e) => splitAddresses(e)).filter((a) => isValidAddress(a));
  if (configured.length > 0) out.push(...configured.map((a) => ({ address: a, userId: userIdByEmail(a) })));
  else out.push(...activeUsers('HR'));
  return dedupe(out);
}

/** Overstay email recipients: Settings.security_alert_email (one or more addresses) or all active SECURITY users. */
export function securityRecipients(): Recipient[] {
  const configured = splitAddresses(getSettings().securityAlertEmail).filter((a) => isValidAddress(a));
  if (configured.length > 0) return dedupe(configured.map((a) => ({ address: a, userId: userIdByEmail(a) })));
  return dedupe(activeUsers('SECURITY'));
}
