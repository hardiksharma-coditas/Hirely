// Admin settings (spec 01 §3.3, §4.3, BR-12). Values live in M0's settings row; M1 owns the editable
// keys, their ranges and the audit. Readers (M5/M6) call core getSettings() fresh on every run.
import type { Request } from 'express';
import { ApiError, audit, clock, db, getSettingsRow, z } from '../../core';

export const SETTINGS_LIMITS = {
  overstayThresholdMinutes: { min: 1, max: 240 },
  retentionDays: { min: 1, max: 90 },
  emailSenderName: { min: 1, max: 100 },
} as const;

export interface AdminSettings {
  overstayThresholdMinutes: number;
  retentionDays: number;
  emailSenderAddress: string | null;
  emailSenderName: string;
  /** Also email overstay alerts to security (OQ-3: in-app first, email as an option). */
  overstayEmailEnabled: boolean;
  /** Recipient for overstay emails; null = all active SECURITY users. */
  securityAlertEmail: string | null;
  updatedAt: string;
  updatedBy: { id: string; name: string } | null;
}

const email = z.string().trim().toLowerCase().max(254).pipe(z.email('Must be a valid email address'));

export const SettingsBody = z.object({
  overstayThresholdMinutes: z.number().int('Must be a whole number').min(1, 'Must be between 1 and 240').max(240, 'Must be between 1 and 240'),
  retentionDays: z.number().int('Must be a whole number').min(1, 'Must be between 1 and 90').max(90, 'Must be between 1 and 90'),
  emailSenderAddress: z.union([z.literal('').transform(() => null), email, z.null()]),
  emailSenderName: z.string().trim().min(1, 'Required').max(100, 'At most 100 characters'),
  overstayEmailEnabled: z.boolean().optional(),
  securityAlertEmail: z.union([z.literal('').transform(() => null), email, z.null()]).optional(),
});
export type SettingsInput = z.infer<typeof SettingsBody>;

export function getAdminSettings(): AdminSettings {
  const r = getSettingsRow();
  const by = r.updated_by ? db.get<{ id: string; name: string }>('SELECT id, name FROM users WHERE id = ?', [r.updated_by]) : undefined;
  return {
    overstayThresholdMinutes: r.overstay_threshold_minutes,
    retentionDays: r.retention_days,
    emailSenderAddress: r.email_sender_address,
    emailSenderName: r.email_sender_name,
    overstayEmailEnabled: r.overstay_email_enabled === 1,
    securityAlertEmail: r.security_alert_email,
    updatedAt: r.updated_at,
    updatedBy: by ?? null,
  };
}

export function updateAdminSettings(input: SettingsInput, req: Request): AdminSettings {
  return db.transaction(() => {
    const before = getAdminSettings();
    // The sender address may stay empty only while it has never been set (first setup, spec 01 §9).
    if (input.emailSenderAddress === null && before.emailSenderAddress !== null) {
      throw new ApiError(422, 'VALIDATION_ERROR', {
        fields: [{ path: 'emailSenderAddress', message: 'A sender address is required once it has been set', code: 'required' }],
      });
    }
    const next = {
      overstayThresholdMinutes: input.overstayThresholdMinutes,
      retentionDays: input.retentionDays,
      emailSenderAddress: input.emailSenderAddress,
      emailSenderName: input.emailSenderName,
      overstayEmailEnabled: input.overstayEmailEnabled ?? before.overstayEmailEnabled,
      securityAlertEmail: input.securityAlertEmail === undefined ? before.securityAlertEmail : input.securityAlertEmail,
    };
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const k of Object.keys(next) as Array<keyof typeof next>) {
      if (before[k] !== next[k]) changes[k] = { from: before[k], to: next[k] };
    }
    if (Object.keys(changes).length === 0) return before;
    db.run(
      `UPDATE settings SET overstay_threshold_minutes = ?, retention_days = ?, email_sender_address = ?, email_sender_name = ?,
              overstay_email_enabled = ?, security_alert_email = ?, updated_by = ?, updated_at = ?, version = version + 1
        WHERE id = 1`,
      [
        next.overstayThresholdMinutes,
        next.retentionDays,
        next.emailSenderAddress,
        next.emailSenderName,
        next.overstayEmailEnabled ? 1 : 0,
        next.securityAlertEmail,
        req.user!.id,
        clock.nowIso(),
      ],
    );
    audit.log({ action: 'SETTINGS_UPDATED', entityType: 'Settings', entityId: '1', details: { changes } }, req);
    return getAdminSettings();
  });
}
