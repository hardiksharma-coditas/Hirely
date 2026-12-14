// /admin/settings (ADMIN). Spec 01 §3.3, §5: overstay threshold, retention days, email sender, plus the
// optional overstay email to security (OQ-3). Inline validation; warning when lowering retention.
import { useEffect, useState, type FormEvent } from 'react';
import { Alert, AsyncBlock, Button, Card, DateTime, Field, PageHeader, useAsync } from '../../app/ui';
import { ApiClientError, errorMessage } from '../../core/api';
import { authApi, fieldErrors, type AdminSettings, type SettingsInput } from './api';
import './auth.css';

interface Draft {
  overstayThresholdMinutes: string;
  retentionDays: string;
  emailSenderAddress: string;
  emailSenderName: string;
  overstayEmailEnabled: boolean;
  securityAlertEmail: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function toDraft(s: AdminSettings): Draft {
  return {
    overstayThresholdMinutes: String(s.overstayThresholdMinutes),
    retentionDays: String(s.retentionDays),
    emailSenderAddress: s.emailSenderAddress ?? '',
    emailSenderName: s.emailSenderName,
    overstayEmailEnabled: s.overstayEmailEnabled,
    securityAlertEmail: s.securityAlertEmail ?? '',
  };
}

function intIn(v: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(v.trim())) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

export function validateSettings(d: Draft, saved: AdminSettings | null): Record<string, string> {
  const e: Record<string, string> = {};
  if (intIn(d.overstayThresholdMinutes, 1, 240) === null) e.overstayThresholdMinutes = 'Enter a whole number from 1 to 240.';
  if (intIn(d.retentionDays, 1, 90) === null) e.retentionDays = 'Enter a whole number from 1 to 90.';
  const addr = d.emailSenderAddress.trim();
  if (addr && (!EMAIL_RE.test(addr) || addr.length > 254)) e.emailSenderAddress = 'Enter a valid email address.';
  if (!addr && saved?.emailSenderAddress) e.emailSenderAddress = 'A sender address is required once it has been set.';
  const name = d.emailSenderName.trim();
  if (!name) e.emailSenderName = 'Enter a sender name.';
  else if (name.length > 100) e.emailSenderName = 'At most 100 characters.';
  const sec = d.securityAlertEmail.trim();
  if (sec && !EMAIL_RE.test(sec)) e.securityAlertEmail = 'Enter a valid email address.';
  return e;
}

export function SettingsPage() {
  const state = useAsync((signal) => authApi.getSettings(signal), []);
  const [saved, setSaved] = useState<AdminSettings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);

  useEffect(() => {
    if (state.data) {
      setSaved(state.data);
      setDraft(toDraft(state.data));
    }
  }, [state.data]);

  const set = (patch: Partial<Draft>) => {
    if (!draft) return;
    const next = { ...draft, ...patch };
    setDraft(next);
    setErrors(validateSettings(next, saved));
  };

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    const errs = validateSettings(draft, saved);
    setErrors(errs);
    setNotice(null);
    if (Object.keys(errs).length) return;
    const body: SettingsInput = {
      overstayThresholdMinutes: Number(draft.overstayThresholdMinutes),
      retentionDays: Number(draft.retentionDays),
      emailSenderAddress: draft.emailSenderAddress.trim() || null,
      emailSenderName: draft.emailSenderName.trim(),
      overstayEmailEnabled: draft.overstayEmailEnabled,
      securityAlertEmail: draft.securityAlertEmail.trim() || null,
    };
    setBusy(true);
    try {
      const s = await authApi.saveSettings(body);
      setSaved(s);
      setDraft(toDraft(s));
      setNotice({ tone: 'success', text: 'Settings saved. They apply from the next job run or email.' });
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 422) setErrors(fieldErrors(err.details));
      setNotice({ tone: 'danger', text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  }

  const retentionLowered = !!saved && !!draft && intIn(draft.retentionDays, 1, 90) !== null && Number(draft.retentionDays) < saved.retentionDays;

  return (
    <div className="auth-narrow">
      <PageHeader
        title="Settings"
        subtitle={
          saved ? (
            <>
              Last updated <DateTime value={saved.updatedAt} />
              {saved.updatedBy ? ` by ${saved.updatedBy.name}` : ''}
            </>
          ) : undefined
        }
      />
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <AsyncBlock state={state} errorTitle="Could not load settings">
        {() =>
          draft ? (
            <form className="auth-form" onSubmit={onSubmit} noValidate>
              <Card title="Security desk">
                <Field label="Overstay threshold (minutes)" hint="Alert security this long after a candidate's interviews are complete. 1–240." error={errors.overstayThresholdMinutes}>
                  {(id) => (
                    <input id={id} type="number" inputMode="numeric" min={1} max={240} value={draft.overstayThresholdMinutes} onChange={(e) => set({ overstayThresholdMinutes: e.target.value })} />
                  )}
                </Field>
                <label className="auth-checkbox">
                  <input type="checkbox" checked={draft.overstayEmailEnabled} onChange={(e) => set({ overstayEmailEnabled: e.target.checked })} />
                  Also email overstay alerts to security
                </label>
                {draft.overstayEmailEnabled ? (
                  <Field label="Security alert email (optional)" hint="Leave empty to email every active security user." error={errors.securityAlertEmail}>
                    {(id) => <input id={id} type="email" value={draft.securityAlertEmail} onChange={(e) => set({ securityAlertEmail: e.target.value })} />}
                  </Field>
                ) : null}
              </Card>
              <Card title="Data retention">
                <Field label="Retention (days)" hint="Candidate photos and ID files are deleted this many days after their last round. 1–90." error={errors.retentionDays}>
                  {(id) => <input id={id} type="number" inputMode="numeric" min={1} max={90} value={draft.retentionDays} onChange={(e) => set({ retentionDays: e.target.value })} />}
                </Field>
                {retentionLowered ? <Alert tone="warning">Files older than the new limit will be deleted at the next daily purge.</Alert> : null}
              </Card>
              <Card title="Email sender">
                {!saved?.emailSenderAddress ? <Alert tone="warning">No sender address is set yet. Emails are not sent until you set one.</Alert> : null}
                <Field label="Sender address" error={errors.emailSenderAddress}>
                  {(id) => <input id={id} type="email" autoCapitalize="none" value={draft.emailSenderAddress} onChange={(e) => set({ emailSenderAddress: e.target.value })} />}
                </Field>
                <Field label="Sender name" error={errors.emailSenderName}>
                  {(id) => <input id={id} maxLength={100} value={draft.emailSenderName} onChange={(e) => set({ emailSenderName: e.target.value })} />}
                </Field>
              </Card>
              <div className="auth-form__actions">
                <Button type="submit" variant="primary" loading={busy} disabled={Object.keys(errors).length > 0}>
                  Save settings
                </Button>
              </div>
            </form>
          ) : null
        }
      </AsyncBlock>
    </div>
  );
}
