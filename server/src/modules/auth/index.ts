// Module: auth (M1) — login/logout/change-password, admin user management, admin settings,
// interviewer directory. Spec: specs/01-auth-and-users.md. GET /api/auth/me is served by core.
//
//   POST  /api/auth/login                         (public)        { email, password }
//   POST  /api/auth/logout                        auth.self
//   POST  /api/auth/change-password               auth.self       { currentPassword, newPassword }
//   GET   /api/auth/password-policy               (public)        { minLength, maxLength, hint }
//   GET   /api/admin/users                        users.manage    ?q&role&active&page&pageSize&sort
//   POST  /api/admin/users                        users.manage    { name, email, role, temporaryPassword? }
//   GET   /api/admin/users/:id                    users.manage
//   PATCH /api/admin/users/:id                    users.manage    { name?, email?, role? }
//   GET   /api/admin/users/:id/future-rounds      users.manage
//   POST  /api/admin/users/:id/deactivate         users.manage    { reason? }
//   POST  /api/admin/users/:id/reactivate         users.manage
//   POST  /api/admin/users/:id/reset-password     users.manage    { temporaryPassword? }
//   POST  /api/admin/users/:id/unlock             users.manage
//   GET   /api/admin/settings                     settings.manage
//   PUT   /api/admin/settings                     settings.manage
//   GET   /api/users/interviewers                 users.lookup.interviewers
import type { Router } from 'express';
import { ApiError, clearSessionCookie, audit, noStore, requirePermission, revokeSession, ROLES, setSessionCookie, validate, z, zs } from '../../core';
import type { ServerModule } from '../../core/types';
import { getAdminSettings, SettingsBody, updateAdminSettings } from './adminSettings';
import { changeOwnPassword, createLoginRateLimiter, login } from './login';
import { PASSWORD_MAX, PASSWORD_MIN, PASSWORD_POLICY_HINT } from './passwordPolicy';
import {
  createUserByAdmin,
  deactivateUser,
  futureScheduledRounds,
  listActiveInterviewers,
  listUsers,
  reactivateUser,
  requireUser,
  resetPassword,
  toDetail,
  unlockUser,
  updateUserByAdmin,
} from './users';

const LoginBody = z.object({ email: z.string().max(320), password: z.string().max(1024) });
const ChangePasswordBody = z.object({ currentPassword: z.string().max(1024), newPassword: z.string().max(1024) });

const Email = z.string().trim().toLowerCase().max(254, 'At most 254 characters').pipe(z.email('Must be a valid email address'));
const Name = z.string().trim().min(1, 'Required').max(100, 'At most 100 characters');
const Role = z.enum(ROLES);
const TempPassword = z.string().max(1024).optional();

const CreateUserBody = z.object({ name: Name, email: Email, role: Role, temporaryPassword: TempPassword });
const UpdateUserBody = z
  .object({ name: Name.optional(), email: Email.optional(), role: Role.optional() })
  .refine((b) => b.name !== undefined || b.email !== undefined || b.role !== undefined, { message: 'Nothing to update' });
const DeactivateBody = z.object({ reason: z.string().trim().max(500).optional() });
const ResetBody = z.object({ temporaryPassword: TempPassword });
const ListQuery = zs.pagination(100, 25).extend({
  q: z.string().trim().max(200).optional(),
  role: Role.optional(),
  active: zs.boolString().optional(),
  sort: z.enum(['name', '-name', 'email', '-email', 'role', '-role', 'lastLoginAt', '-lastLoginAt', 'createdAt', '-createdAt']).optional(),
});

const v422 = { status: 422 } as const;

function idParam(raw: unknown): string {
  const id = String(raw);
  if (!zs.id().safeParse(id).success) throw ApiError.notFound('USER_NOT_FOUND', undefined, 'User not found.');
  return id;
}

export const module: ServerModule = {
  name: 'auth',
  register(router: Router) {
    const limiter = createLoginRateLimiter();

    // ───────── auth (any user) ─────────
    router.post('/auth/login', async (req, res) => {
      const retryAfter = limiter.hit(req.ip ?? 'unknown');
      if (retryAfter > 0) {
        res.setHeader('Retry-After', String(retryAfter));
        throw new ApiError(429, 'RATE_LIMITED', { retryAfterSeconds: retryAfter }, 'Too many login attempts. Try again in a few minutes.');
      }
      const body = validate(LoginBody, req.body ?? {}, v422);
      const result = await login(body.email, body.password, req);
      setSessionCookie(res, result.session.token, result.session.expiresAt);
      noStore(res);
      res.json({ user: result.user, mustChangePassword: result.mustChangePassword, csrfToken: result.csrfToken, landingPath: result.landingPath });
    });

    router.post('/auth/logout', requirePermission('auth.self'), (req, res) => {
      revokeSession(req.authSession!.id, 'LOGOUT');
      audit.log({ action: 'AUTH_LOGOUT', entityType: 'User', entityId: req.user!.id }, req);
      clearSessionCookie(res);
      res.status(204).end();
    });

    router.post('/auth/change-password', requirePermission('auth.self'), async (req, res) => {
      const body = validate(ChangePasswordBody, req.body ?? {}, v422);
      await changeOwnPassword(body.currentPassword, body.newPassword, req);
      res.status(204).end();
    });

    router.get('/auth/password-policy', (_req, res) => {
      res.json({ minLength: PASSWORD_MIN, maxLength: PASSWORD_MAX, hint: PASSWORD_POLICY_HINT });
    });

    // ───────── admin: users ─────────
    const manage = requirePermission('users.manage');

    router.get('/admin/users', manage, (req, res) => {
      const q = validate(ListQuery, req.query, v422);
      noStore(res);
      res.json(listUsers(q));
    });

    router.post('/admin/users', manage, async (req, res) => {
      const body = validate(CreateUserBody, req.body ?? {}, v422);
      const out = await createUserByAdmin(body, req);
      noStore(res);
      res.status(201).json(out);
    });

    router.get('/admin/users/:id', manage, (req, res) => {
      noStore(res);
      res.json(toDetail(requireUser(idParam(req.params.id))));
    });

    router.patch('/admin/users/:id', manage, (req, res) => {
      const id = idParam(req.params.id);
      const body = validate(UpdateUserBody, req.body ?? {}, v422);
      res.json(updateUserByAdmin(id, body, req));
    });

    router.get('/admin/users/:id/future-rounds', manage, (req, res) => {
      const user = requireUser(idParam(req.params.id));
      const rounds = user.role === 'INTERVIEWER' ? futureScheduledRounds(user.id) : [];
      res.json({ count: rounds.length, rounds });
    });

    router.post('/admin/users/:id/deactivate', manage, (req, res) => {
      const id = idParam(req.params.id);
      const body = validate(DeactivateBody, req.body ?? {}, v422);
      res.json(deactivateUser(id, body.reason, req));
    });

    router.post('/admin/users/:id/reactivate', manage, (req, res) => {
      res.json(reactivateUser(idParam(req.params.id), req));
    });

    router.post('/admin/users/:id/reset-password', manage, async (req, res) => {
      const id = idParam(req.params.id);
      const body = validate(ResetBody, req.body ?? {}, v422);
      const out = await resetPassword(id, body.temporaryPassword, req);
      noStore(res);
      res.json(out);
    });

    router.post('/admin/users/:id/unlock', manage, (req, res) => {
      unlockUser(idParam(req.params.id), req);
      res.status(204).end();
    });

    // ───────── admin: settings ─────────
    router.get('/admin/settings', requirePermission('settings.manage'), (_req, res) => {
      noStore(res);
      res.json(getAdminSettings());
    });

    router.put('/admin/settings', requirePermission('settings.manage'), (req, res) => {
      const body = validate(SettingsBody, req.body ?? {}, v422);
      res.json(updateAdminSettings(body, req));
    });

    // ───────── directory ─────────
    router.get('/users/interviewers', requirePermission('users.lookup.interviewers'), (_req, res) => {
      res.json(listActiveInterviewers());
    });
  },
};
