// Versioned DPDP consent text (spec 03 §5.3). The text shown is identified by version + sha256,
// which M3 stores on each consent row. Add a new version here when legal changes the wording, then
// bump Settings.consent_text_version.

import { sha256Hex } from './crypto';
import { getSettings } from './settings';

export const CONSENT_TEXTS: Record<string, string> = {
  '2026-12-v1':
    'Notice under the Digital Personal Data Protection Act, 2023. {organisation} collects your photograph and a copy of your ' +
    'identity document ({idType}) only to verify your identity at our campus gate on your interview day(s) and to keep our ' +
    'campus secure. Only authorised HR, interviewers and security staff can access them. They are stored securely and ' +
    'automatically deleted {retentionDays} days after your last interview round. A text record of the verification is kept ' +
    'for audit. You may withdraw consent or ask for deletion by contacting {grievanceContact}. If you withdraw before your ' +
    'interview, we may not be able to admit you to campus.',
};

export interface ConsentText {
  version: string;
  text: string;
  sha256: string;
}

/** The consent text for a version (default: Settings.consent_text_version) with placeholders filled from Settings. */
export function getConsentText(version?: string, vars: { idType?: string } = {}): ConsentText {
  const s = getSettings();
  const v = version ?? s.consentTextVersion;
  const template = CONSENT_TEXTS[v];
  if (!template) throw new Error(`Unknown consent text version ${v}`);
  const text = template
    .replace('{organisation}', s.organisationName)
    .replace('{idType}', vars.idType ?? 'the ID type you provide')
    .replace('{retentionDays}', String(s.retentionDays))
    .replace('{grievanceContact}', s.grievanceContact);
  return { version: v, text, sha256: sha256Hex(text) };
}
