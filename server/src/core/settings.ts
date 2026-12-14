// Settings (singleton row id = 1). Read fresh on every call — never cache across requests/job runs,
// so admin changes apply on the next tick (spec 01 BR-12, spec 06 §3.5). M1 owns editing/validation.

import { db, parseJson, toBool } from './db';

export interface SettingsRow {
  id: 1;
  overstay_threshold_minutes: number;
  retention_days: number;
  signed_url_ttl_seconds: number;
  campus_timezone: string;
  campus_name: string;
  organisation_name: string;
  grievance_contact: string;
  email_sender_address: string | null;
  email_sender_name: string;
  email_reply_to: string | null;
  hr_notification_emails: string;
  security_alert_email: string | null;
  overstay_email_enabled: number;
  overstay_check_interval_seconds: number;
  purge_run_time_local: string;
  notification_max_attempts: number;
  attach_ics: number;
  outcome_correction_window_hours: number;
  consent_text_version: string;
  updated_by: string | null;
  updated_at: string;
  version: number;
}

export interface Settings {
  overstayThresholdMinutes: number;
  retentionDays: number;
  signedUrlTtlSeconds: number;
  campusTimezone: string;
  campusName: string;
  organisationName: string;
  grievanceContact: string;
  emailSenderAddress: string | null;
  emailSenderName: string;
  emailReplyTo: string | null;
  hrNotificationEmails: string[];
  securityAlertEmail: string | null;
  overstayEmailEnabled: boolean;
  overstayCheckIntervalSeconds: number;
  purgeRunTimeLocal: string;
  notificationMaxAttempts: number;
  attachIcs: boolean;
  outcomeCorrectionWindowHours: number;
  consentTextVersion: string;
  updatedBy: string | null;
  updatedAt: string;
  version: number;
}

export function getSettingsRow(): SettingsRow {
  const row = db.get<SettingsRow>('SELECT * FROM settings WHERE id = 1');
  if (!row) throw new Error('Settings row missing (migration 0001 inserts it).');
  return row;
}

/** Current settings, camelCased. */
export function getSettings(): Settings {
  const r = getSettingsRow();
  return {
    overstayThresholdMinutes: r.overstay_threshold_minutes,
    retentionDays: r.retention_days,
    signedUrlTtlSeconds: r.signed_url_ttl_seconds,
    campusTimezone: r.campus_timezone,
    campusName: r.campus_name,
    organisationName: r.organisation_name,
    grievanceContact: r.grievance_contact,
    emailSenderAddress: r.email_sender_address,
    emailSenderName: r.email_sender_name,
    emailReplyTo: r.email_reply_to,
    hrNotificationEmails: parseJson<string[]>(r.hr_notification_emails, []),
    securityAlertEmail: r.security_alert_email,
    overstayEmailEnabled: toBool(r.overstay_email_enabled),
    overstayCheckIntervalSeconds: r.overstay_check_interval_seconds,
    purgeRunTimeLocal: r.purge_run_time_local,
    notificationMaxAttempts: r.notification_max_attempts,
    attachIcs: toBool(r.attach_ics),
    outcomeCorrectionWindowHours: r.outcome_correction_window_hours,
    consentTextVersion: r.consent_text_version,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
    version: r.version,
  };
}

/** Shorthand for the one setting nearly every module needs. */
export function campusTimezone(): string {
  return getSettingsRow().campus_timezone;
}
