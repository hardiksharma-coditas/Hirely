// /admin/users/new and /admin/users/:id (ADMIN). Spec 01 §5: one-time temporary password modal;
// Deactivate / Reactivate, Reset password, Unlock (only when locked); deactivation blocked while the
// interviewer has upcoming rounds.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ROLES, type Role } from '../../../../shared/enums';
import { formatDateTime } from '../../../../shared/time';
import { Alert, AsyncBlock, Button, Card, ConfirmDialog, DateTime, Field, KeyValue, Modal, PageHeader, ROLE_LABELS, useAsync } from '../../app/ui';
import { ApiClientError, errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import { authApi, fieldErrors, type FutureRound, type UserDetail } from './api';
import { UserStatus } from './UsersListPage';
import './auth.css';

const CONFLICT_MESSAGES: Record<string, string> = {
  EMAIL_TAKEN: 'Another account already uses this email. Change the old account’s email first if the address is being reused.',
  LAST_ADMIN: 'There must always be at least one active admin.',
  SELF_ROLE_CHANGE: 'You cannot change your own role.',
  SELF_DEACTIVATE: 'You cannot deactivate your own account.',
  USER_HAS_FUTURE_ROUNDS: 'This interviewer has upcoming scheduled rounds. HR must reschedule or cancel them first.',
};

function message(err: unknown): string {
  if (err instanceof ApiClientError && CONFLICT_MESSAGES[err.code]) return CONFLICT_MESSAGES[err.code];
  return errorMessage(err);
}

/** One-time display of a temporary password. */
export function TemporaryPasswordModal({ password, onClose, title = 'Temporary password' }: { password: string | null; onClose: () => void; title?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(password ?? '');
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <Modal open={!!password} title={title} onClose={onClose} footer={<Button variant="primary" onClick={onClose}>I have copied it</Button>}>
      <Alert tone="warning" title="This will not be shown again.">
        Give it to the user in person or over a trusted channel. They must change it when they first log in.
      </Alert>
      <div className="auth-secret">
        <code data-testid="temp-password">{password}</code>
        <Button size="sm" onClick={() => void copy()}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </Modal>
  );
}

interface FormState {
  name: string;
  email: string;
  role: Role;
}

function UserForm({
  initial,
  submitLabel,
  busy,
  errors,
  disableRole,
  onSubmit,
}: {
  initial: FormState;
  submitLabel: string;
  busy: boolean;
  errors: Record<string, string>;
  disableRole?: boolean;
  onSubmit: (v: FormState) => void;
}) {
  const [v, setV] = useState<FormState>(initial);
  const [local, setLocal] = useState<Record<string, string>>({});
  useEffect(() => setV(initial), [initial]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!v.name.trim()) errs.name = 'Enter a name.';
    else if (v.name.trim().length > 100) errs.name = 'At most 100 characters.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim())) errs.email = 'Enter a valid email address.';
    setLocal(errs);
    if (Object.keys(errs).length === 0) onSubmit({ ...v, name: v.name.trim(), email: v.email.trim() });
  }

  const err = { ...errors, ...local };
  return (
    <form className="auth-form" onSubmit={submit} noValidate>
      <Field label="Name" error={err.name}>
        {(id) => <input id={id} value={v.name} maxLength={100} onChange={(e) => setV({ ...v, name: e.target.value })} />}
      </Field>
      <Field label="Email" error={err.email}>
        {(id) => <input id={id} type="email" autoCapitalize="none" value={v.email} onChange={(e) => setV({ ...v, email: e.target.value })} />}
      </Field>
      <Field label="Role" error={err.role} hint={disableRole ? 'You cannot change your own role.' : undefined}>
        {(id) => (
          <select id={id} value={v.role} disabled={disableRole} onChange={(e) => setV({ ...v, role: e.target.value as Role })}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABELS[r]}
              </option>
            ))}
          </select>
        )}
      </Field>
      <div className="auth-form__actions">
        <Button type="submit" variant="primary" loading={busy}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function UserCreatePage() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; password: string } | null>(null);
  const [initial] = useState<FormState>({ name: '', email: '', role: 'INTERVIEWER' });

  async function create(v: FormState) {
    setBusy(true);
    setErrors({});
    setFormError(null);
    try {
      const res = await authApi.createUser(v);
      setCreated({ id: res.user.id, password: res.temporaryPassword });
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'EMAIL_TAKEN') setErrors({ email: CONFLICT_MESSAGES.EMAIL_TAKEN });
      else if (err instanceof ApiClientError && err.status === 422) setErrors(fieldErrors(err.details));
      else setFormError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-narrow">
      <PageHeader title="Add user" back={{ to: '/admin/users', label: 'Users' }} />
      {formError ? <Alert tone="danger">{formError}</Alert> : null}
      <Card>
        <p className="ui-muted">A temporary password is generated. The user must change it when they first log in.</p>
        <UserForm initial={initial} submitLabel="Create user" busy={busy} errors={errors} onSubmit={create} />
      </Card>
      <TemporaryPasswordModal
        title="User created"
        password={created?.password ?? null}
        onClose={() => {
          const id = created?.id;
          setCreated(null);
          if (id) navigate(`/admin/users/${id}`, { replace: true });
        }}
      />
    </div>
  );
}

export function UserDetailPage() {
  const { id = '' } = useParams();
  const auth = useAuth();
  const state = useAsync((signal) => authApi.getUser(id, signal), [id]);
  const [user, setUser] = useState<UserDetail | null>(null);
  useEffect(() => {
    if (state.data) setUser(state.data);
  }, [state.data]);

  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [tempPassword, setTempPassword] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | 'deactivate' | 'reset'>(null);
  const [futureRounds, setFutureRounds] = useState<FutureRound[] | null>(null);
  const [reason, setReason] = useState('');
  const isSelf = auth.user?.id === id;

  async function run<T>(key: string, fn: () => Promise<T>, ok?: (r: T) => void) {
    setBusy(key);
    setNotice(null);
    try {
      const r = await fn();
      ok?.(r);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'USER_HAS_FUTURE_ROUNDS') {
        setFutureRounds((err.details as { rounds?: FutureRound[] } | null)?.rounds ?? []);
      }
      if (err instanceof ApiClientError && err.code === 'EMAIL_TAKEN') setErrors({ email: CONFLICT_MESSAGES.EMAIL_TAKEN });
      else if (err instanceof ApiClientError && err.status === 422) setErrors(fieldErrors(err.details));
      setNotice({ tone: 'danger', text: message(err) });
    } finally {
      setBusy(null);
    }
  }

  async function openDeactivate() {
    setReason('');
    setFutureRounds(null);
    setDialog('deactivate');
    if (user?.role === 'INTERVIEWER') {
      try {
        const r = await authApi.futureRounds(id);
        setFutureRounds(r.rounds);
      } catch {
        setFutureRounds(null);
      }
    }
  }

  const blocked = !!futureRounds && futureRounds.length > 0;

  return (
    <div className="auth-narrow">
      <PageHeader title={user?.name ?? 'User'} back={{ to: '/admin/users', label: 'Users' }} />
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <AsyncBlock state={state} errorTitle="Could not load this user">
        {() =>
          user ? (
            <>
              <Card title="Account">
                <KeyValue
                  items={[
                    ['Status', <UserStatus key="s" user={user} />],
                    ['Last login', <DateTime key="l" value={user.lastLoginAt} fallback="Never" />],
                    ['Must change password', user.mustChangePassword ? 'Yes' : 'No'],
                    ['Created', <DateTime key="c" value={user.createdAt} />],
                    ...(user.locked && user.lockedUntil ? ([['Locked until', <DateTime key="lu" value={user.lockedUntil} />]] as Array<[string, ReactNode]>) : []),
                    ...(user.deactivatedAt
                      ? ([['Deactivated', `${formatDateTime(user.deactivatedAt, auth.timezone)}${user.deactivatedBy ? ` by ${user.deactivatedBy.name}` : ''}`]] as Array<[string, ReactNode]>)
                      : []),
                  ]}
                />
                <div className="auth-form__actions">
                  {user.active ? (
                    <Button variant="danger" disabled={isSelf} title={isSelf ? 'You cannot deactivate yourself' : undefined} onClick={() => void openDeactivate()}>
                      Deactivate
                    </Button>
                  ) : (
                    <Button
                      loading={busy === 'reactivate'}
                      onClick={() =>
                        void run('reactivate', () => authApi.reactivate(id), (u) => {
                          setUser(u);
                          setNotice({ tone: 'success', text: 'User reactivated.' });
                        })
                      }
                    >
                      Reactivate
                    </Button>
                  )}
                  {user.active ? <Button onClick={() => setDialog('reset')}>Reset password</Button> : null}
                  {user.locked ? (
                    <Button
                      loading={busy === 'unlock'}
                      onClick={() =>
                        void run('unlock', () => authApi.unlock(id), () => {
                          setUser({ ...user, locked: false, lockedUntil: null });
                          setNotice({ tone: 'success', text: 'Account unlocked.' });
                        })
                      }
                    >
                      Unlock
                    </Button>
                  ) : null}
                </div>
              </Card>
              <Card title="Details">
                <UserForm
                  initial={{ name: user.name, email: user.email, role: user.role }}
                  submitLabel="Save changes"
                  busy={busy === 'save'}
                  errors={errors}
                  disableRole={isSelf}
                  onSubmit={(v) => {
                    setErrors({});
                    const body: { name?: string; email?: string; role?: Role } = {};
                    if (v.name !== user.name) body.name = v.name;
                    if (v.email.toLowerCase() !== user.email) body.email = v.email;
                    if (v.role !== user.role) body.role = v.role;
                    if (Object.keys(body).length === 0) return setNotice({ tone: 'success', text: 'No changes to save.' });
                    void run('save', () => authApi.updateUser(id, body), (u) => {
                      setUser(u);
                      setNotice({
                        tone: 'success',
                        text: body.role || body.email ? 'Saved. The user was logged out and must log in again.' : 'Saved.',
                      });
                    });
                  }}
                />
              </Card>
            </>
          ) : null
        }
      </AsyncBlock>

      <ConfirmDialog
        open={dialog === 'deactivate'}
        title={`Deactivate ${user?.name ?? 'user'}?`}
        confirmLabel="Deactivate"
        busy={busy === 'deactivate'}
        onCancel={() => setDialog(null)}
        onConfirm={() => {
          if (blocked) return;
          void run('deactivate', () => authApi.deactivate(id, reason.trim()), (u) => {
            setUser(u);
            setDialog(null);
            setNotice({
              tone: 'success',
              text: `User deactivated and logged out.${u.slotsCancelled ? ` ${u.slotsCancelled} future free slot(s) were cancelled.` : ''}`,
            });
          });
        }}
      >
        {blocked ? (
          <Alert tone="danger" title="This interviewer still has upcoming rounds.">
            Ask HR to reschedule or cancel these rounds first:
            <ul className="auth-rounds">
              {futureRounds!.map((r) => (
                <li key={r.roundId}>
                  {formatDateTime(r.startAt, auth.timezone)}
                </li>
              ))}
            </ul>
          </Alert>
        ) : (
          <>
            <p>They will be logged out and can no longer log in. Their history stays.{user?.role === 'INTERVIEWER' ? ' Their future free slots will be cancelled.' : ''}</p>
            <Field label="Reason (optional)">
              {(fid) => <input id={fid} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />}
            </Field>
          </>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={dialog === 'reset'}
        title={`Reset password for ${user?.name ?? 'user'}?`}
        confirmLabel="Reset password"
        busy={busy === 'reset'}
        onCancel={() => setDialog(null)}
        onConfirm={() =>
          void run('reset', () => authApi.resetPassword(id), (r) => {
            setDialog(null);
            setTempPassword(r.temporaryPassword);
            if (user) setUser({ ...user, mustChangePassword: true, locked: false, lockedUntil: null });
          })
        }
      >
        <p>A new temporary password is generated. The user is logged out everywhere and must change it at next login.</p>
      </ConfirmDialog>

      <TemporaryPasswordModal title="Password reset" password={tempPassword} onClose={() => setTempPassword(null)} />
    </div>
  );
}
