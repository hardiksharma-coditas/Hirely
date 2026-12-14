// Small shared pieces for the M3 screens.
import { useEffect, useState, type ReactNode } from 'react';
import type { CandidateState } from '../../../../shared/enums';
import { errorMessage } from '../../core/api';
import { candidatesApi, type ConsentPayload, type ConsentText } from './api';

export const STATUS_LABELS: Record<CandidateState, string> = {
  UNSCHEDULED: 'Not scheduled',
  SCHEDULED: 'Scheduled',
  CHECKED_IN: 'Checked in',
  INTERVIEW_COMPLETE: 'Interview complete',
  CHECKED_OUT: 'Checked out',
  REJECTED_AT_GATE: 'Rejected at gate',
};

export function StatusBadge({ status }: { status: CandidateState }) {
  return <span className={`m3-badge m3-badge--${status.toLowerCase()}`}>{STATUS_LABELS[status] ?? status}</span>;
}

export const ID_TYPE_LABELS: Record<string, string> = {
  AADHAAR: 'Aadhaar (masked)',
  PAN: 'PAN card',
  PASSPORT: 'Passport',
  DRIVING_LICENCE: 'Driving licence',
  VOTER_ID: 'Voter ID',
  OTHER: 'Other',
};

export function formatDateTime(iso: string | null | undefined, tz: string): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
}

export function formatTime(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-IN', { timeZone: tz, timeStyle: 'short' }).format(new Date(iso));
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="m3-error" role="alert">
      {errorMessage(error)}
    </div>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="m3-modal-backdrop" onClick={onClose}>
      <div className="m3-modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="m3-modal-head">
          <h2>{title}</h2>
          <button type="button" className="m3-btn m3-btn--ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ───────── consent panel (spec 03 §5.3) ─────────

export interface ConsentState {
  accepted: boolean;
  method: '' | 'WRITTEN' | 'EMAIL' | 'VERBAL';
  note: string;
  aadhaarMasked: boolean;
}

export const emptyConsent: ConsentState = { accepted: false, method: '', note: '', aadhaarMasked: false };

export function consentReady(c: ConsentState, idType: string): boolean {
  return c.accepted && c.method !== '' && (idType !== 'AADHAAR' || c.aadhaarMasked);
}

export function consentPayload(c: ConsentState, version: string): ConsentPayload {
  return {
    accepted: true,
    consentTextVersion: version,
    method: c.method as ConsentPayload['method'],
    note: c.note.trim() || undefined,
    aadhaarMasked: c.aadhaarMasked || undefined,
  };
}

export const CONSENT_LABEL =
  'I confirm the candidate has read this notice and consents to the collection and processing of their photo and identity document for these purposes.';

/** Loads the current consent text (re-fetch by bumping `reloadKey`, e.g. after CONSENT_VERSION_STALE). */
export function useConsentText(idType: string, reloadKey = 0) {
  const [text, setText] = useState<ConsentText | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    candidatesApi
      .consentText(idType ? (ID_TYPE_LABELS[idType] ?? idType) : undefined)
      .then((t) => live && (setText(t), setError(null)))
      .catch((e) => live && setError(e));
    return () => {
      live = false;
    };
  }, [idType, reloadKey]);
  return { text, error };
}

export function ConsentPanel({
  text,
  value,
  onChange,
  idType,
}: {
  text: ConsentText | null;
  value: ConsentState;
  onChange: (v: ConsentState) => void;
  idType: string;
}) {
  return (
    <fieldset className="m3-consent" data-testid="consent-panel">
      <legend>Consent (DPDP Act, 2023)</legend>
      <div className="m3-consent-text" aria-live="polite">
        {text ? text.text : 'Loading consent text…'}
        {text ? <div className="m3-muted">Version {text.version}</div> : null}
      </div>
      <label className="m3-check">
        <input type="checkbox" checked={value.accepted} onChange={(e) => onChange({ ...value, accepted: e.target.checked })} />
        <span>{CONSENT_LABEL}</span>
      </label>
      <div className="m3-row">
        <label className="m3-field">
          <span>How was consent obtained?</span>
          <select value={value.method} onChange={(e) => onChange({ ...value, method: e.target.value as ConsentState['method'] })} required>
            <option value="">Select…</option>
            <option value="WRITTEN">Written</option>
            <option value="EMAIL">Email</option>
            <option value="VERBAL">Verbal</option>
          </select>
        </label>
        <label className="m3-field m3-grow">
          <span>Note (optional)</span>
          <input value={value.note} maxLength={500} onChange={(e) => onChange({ ...value, note: e.target.value })} placeholder="e.g. consent email dated 12 Dec" />
        </label>
      </div>
      {idType === 'AADHAAR' ? (
        <label className="m3-check">
          <input type="checkbox" checked={value.aadhaarMasked} onChange={(e) => onChange({ ...value, aadhaarMasked: e.target.checked })} />
          <span>The Aadhaar copy is masked (only the last 4 digits are visible). Unmasked Aadhaar is not accepted.</span>
        </label>
      ) : null}
    </fieldset>
  );
}

// ───────── file picker with preview + client-side checks ─────────

const MB = 1024 * 1024;
export const FILE_RULES = {
  photo: { types: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 5 * MB, label: 'JPEG, PNG or WEBP, up to 5 MB, at least 200×200 px' },
  idDocument: { types: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'], maxBytes: 10 * MB, label: 'JPEG, PNG, WEBP or PDF, up to 10 MB' },
} as const;

export function checkFile(kind: keyof typeof FILE_RULES, f: File): string | null {
  const rule = FILE_RULES[kind];
  if (!(rule.types as readonly string[]).includes(f.type)) return `Unsupported file type. Use ${rule.label}.`;
  if (f.size > rule.maxBytes) return `The file is too large (max ${rule.maxBytes / MB} MB).`;
  return null;
}

export function FilePicker({
  kind,
  label,
  file,
  onChange,
  disabled,
  existingUrl,
}: {
  kind: keyof typeof FILE_RULES;
  label: string;
  file: File | null;
  onChange: (f: File | null) => void;
  disabled?: boolean;
  existingUrl?: string | null;
}) {
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!file || !file.type.startsWith('image/') || typeof URL.createObjectURL !== 'function') {
      setPreview(null);
      return;
    }
    let u: string | null = null;
    try {
      u = URL.createObjectURL(file);
    } catch {
      u = null; // preview is optional
    }
    setPreview(u);
    return () => {
      if (u) URL.revokeObjectURL(u);
    };
  }, [file]);
  const shown = preview ?? (file ? null : existingUrl);
  return (
    <div className="m3-file">
      <label className="m3-field">
        <span>{label}</span>
        <input
          type="file"
          aria-label={label}
          accept={FILE_RULES[kind].types.join(',')}
          capture={kind === 'photo' ? 'user' : undefined}
          disabled={disabled}
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            const err = f ? checkFile(kind, f) : null;
            setError(err);
            onChange(err ? null : f);
          }}
        />
        <small className="m3-muted">{FILE_RULES[kind].label}</small>
      </label>
      {error ? <div className="m3-error">{error}</div> : null}
      <div className="m3-thumb">
        {shown ? <img src={shown} alt={`${label} preview`} /> : file ? <span className="m3-filename">📄 {file.name}</span> : null}
      </div>
    </div>
  );
}
