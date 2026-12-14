// /account/password (any logged-in user). Forced while must_change_password is set: the shell's Guard
// (M7) redirects every other route here, and this page offers only "Log out" as the way out.
import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, Button, Card, Field, PageHeader } from '../../app/ui';
import { ApiClientError, errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import { authApi, DEFAULT_POLICY, fieldErrors, type PasswordPolicy } from './api';
import { useLogout } from './useLogout';
import './auth.css';

export function ChangePasswordPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const logout = useLogout();
  const forced = !!auth.me?.mustChangePassword;
  const [policy, setPolicy] = useState<PasswordPolicy>(DEFAULT_POLICY);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    authApi.passwordPolicy().then(setPolicy, () => undefined);
  }, []);

  function validate(): Record<string, string> {
    const e: Record<string, string> = {};
    if (!current) e.currentPassword = 'Enter your current password.';
    const len = [...next].length;
    if (len < policy.minLength) e.newPassword = `Use at least ${policy.minLength} characters.`;
    else if (len > policy.maxLength) e.newPassword = `Use at most ${policy.maxLength} characters.`;
    else if (auth.user && next.trim().toLowerCase() === auth.user.email.toLowerCase()) e.newPassword = 'Do not use your email address.';
    else if (next === current) e.newPassword = 'Choose a password different from the current one.';
    if (confirm !== next) e.confirm = 'The passwords do not match.';
    return e;
  }

  async function onSubmit(ev: FormEvent) {
    ev.preventDefault();
    const e = validate();
    setErrors(e);
    setFormError(null);
    if (Object.keys(e).length) return;
    setBusy(true);
    try {
      await authApi.changePassword(current, next, auth.me?.csrfToken ?? '');
      setCurrent('');
      setNext('');
      setConfirm('');
      setDone(true);
      const me = await auth.refresh();
      if (forced && me) navigate(me.landingPath, { replace: true });
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'INVALID_CREDENTIALS') setErrors({ currentPassword: 'Current password is incorrect.' });
      else if (err instanceof ApiClientError && (err.code === 'PASSWORD_POLICY' || err.code === 'PASSWORD_REUSED')) {
        const f = fieldErrors(err.details);
        setErrors({ newPassword: f.newPassword ?? err.message });
      } else setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-narrow">
      <PageHeader
        title={forced ? 'Set a new password' : 'Change password'}
        back={forced ? undefined : { to: auth.me?.landingPath ?? '/', label: 'Back' }}
      />
      {forced ? (
        <Alert tone="warning" title="You must change your password before continuing.">
          Your account was created or reset with a temporary password.
        </Alert>
      ) : null}
      {done && !forced ? <Alert tone="success">Password changed. You were logged out on your other devices.</Alert> : null}
      {formError ? <Alert tone="danger">{formError}</Alert> : null}
      <Card>
        <form onSubmit={onSubmit} noValidate className="auth-form">
          <Field label="Current password" error={errors.currentPassword}>
            {(id) => <input id={id} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />}
          </Field>
          <Field label="New password" hint={policy.hint} error={errors.newPassword}>
            {(id) => <input id={id} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />}
          </Field>
          <Field label="Confirm new password" error={errors.confirm}>
            {(id) => <input id={id} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />}
          </Field>
          <div className="auth-form__actions">
            <Button type="submit" variant="primary" loading={busy}>
              Change password
            </Button>
            {forced ? (
              <Button variant="ghost" onClick={() => void logout()}>
                Log out
              </Button>
            ) : null}
          </div>
        </form>
      </Card>
    </div>
  );
}
