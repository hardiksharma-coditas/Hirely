// Login / lockout / change-password logic (spec 01 §4.1, BR-1 – BR-4, BR-6, BR-14).
import type { Request } from 'express';
import {
  ApiError,
  audit,
  clock,
  createSession,
  db,
  hashPassword,
  LANDING_PATHS,
  revokeSession,
  revokeUserSessions,
  toBool,
  verifyPassword,
  type CreatedSession,
  type Role,
} from '../../core';
import { checkPasswordPolicy, passwordViolationMessage } from './passwordPolicy';
import { findUserByEmail, findUserById, isLocked, normaliseEmail, type UserDbRow } from './users';

export const LOCKOUT_MAX_FAILURES = 5;
export const LOCKOUT_WINDOW_MINUTES = 15;
export const LOCKOUT_DURATION_MINUTES = 15;
export const RATE_LIMIT_MAX = 20;
export const RATE_LIMIT_WINDOW_MS = 5 * 60_000;

const INVALID_CREDENTIALS_MESSAGE = 'Email or password is incorrect.';

function invalidCredentials(): ApiError {
  return new ApiError(401, 'INVALID_CREDENTIALS', undefined, INVALID_CREDENTIALS_MESSAGE);
}

// A real Argon2 hash, verified for unknown emails so response timing is similar (spec 01 §9).
let dummyHash: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword('dummy-password-for-constant-timing');
  return dummyHash;
}

/** Fixed-window per-IP limiter (BR-6). One instance per app (created in register()). */
export function createLoginRateLimiter(max = RATE_LIMIT_MAX, windowMs = RATE_LIMIT_WINDOW_MS) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return {
    /** Records an attempt; returns the retry-after seconds when over the limit, else 0. */
    hit(key: string): number {
      const now = clock.now().getTime();
      let e = hits.get(key);
      if (!e || e.resetAt <= now) {
        e = { count: 0, resetAt: now + windowMs };
        hits.set(key, e);
      }
      e.count++;
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
      return e.count > max ? Math.ceil((e.resetAt - now) / 1000) : 0;
    },
  };
}

export interface LoginResult {
  user: { id: string; name: string; email: string; role: Role };
  mustChangePassword: boolean;
  csrfToken: string;
  landingPath: string;
  session: CreatedSession;
}

function auditFailure(req: Request, attemptedEmail: string, reason: string, user?: UserDbRow): void {
  audit.log(
    {
      action: 'AUTH_LOGIN_FAILED',
      actorId: user?.id ?? null,
      actorType: user ? 'USER' : 'SYSTEM',
      actorRole: user?.role ?? null,
      entityType: 'User',
      entityId: user?.id ?? null,
      // Key is not "email" on purpose: the core deny-list would drop it, and spec 01 §8 wants it recorded.
      details: { attemptedEmail, reason },
    },
    req,
  );
}

export async function login(emailInput: string, password: string, req: Request): Promise<LoginResult> {
  const email = normaliseEmail(emailInput);
  const user = findUserByEmail(email);

  if (!user) {
    await verifyPassword(await getDummyHash(), password);
    auditFailure(req, email, 'UNKNOWN_EMAIL');
    throw invalidCredentials();
  }
  if (!toBool(user.active)) {
    await verifyPassword(user.password_hash ?? (await getDummyHash()), password);
    auditFailure(req, email, 'INACTIVE', user);
    throw invalidCredentials();
  }
  if (isLocked(user)) {
    auditFailure(req, email, 'LOCKED', user);
    throw new ApiError(423, 'ACCOUNT_LOCKED', { lockedUntil: user.locked_until }, 'This account is temporarily locked after too many failed attempts.');
  }

  const ok = await verifyPassword(user.password_hash, password);
  const now = clock.now();
  const nowIso = now.toISOString();

  if (!ok) {
    db.transaction(() => {
      // Re-read inside the transaction (concurrent failures).
      const fresh = findUserById(user.id)!;
      const windowStart = fresh.first_failed_login_at ? new Date(fresh.first_failed_login_at).getTime() : 0;
      const inWindow = windowStart > 0 && now.getTime() - windowStart < LOCKOUT_WINDOW_MINUTES * 60_000;
      const count = inWindow ? fresh.failed_login_count + 1 : 1;
      const firstAt = inWindow ? fresh.first_failed_login_at : nowIso;
      let lockedUntil: string | null = null;
      if (count >= LOCKOUT_MAX_FAILURES) lockedUntil = new Date(now.getTime() + LOCKOUT_DURATION_MINUTES * 60_000).toISOString();
      db.run(`UPDATE users SET failed_login_count = ?, first_failed_login_at = ?, locked_until = COALESCE(?, locked_until) WHERE id = ?`, [
        lockedUntil ? 0 : count,
        lockedUntil ? null : firstAt,
        lockedUntil,
        user.id,
      ]);
      auditFailure(req, email, 'WRONG_PASSWORD', user);
      if (lockedUntil) {
        audit.log(
          { action: 'AUTH_ACCOUNT_LOCKED', actorId: user.id, entityType: 'User', entityId: user.id, details: { lockedUntil, failures: count } },
          req,
        );
      }
    });
    throw invalidCredentials();
  }

  return db.transaction(() => {
    db.run(
      `UPDATE users SET failed_login_count = 0, first_failed_login_at = NULL, locked_until = NULL, last_login_at = ? WHERE id = ?`,
      [nowIso, user.id],
    );
    // No session fixation: drop the session the request came with (if any) and issue a new token.
    if (req.authSession) revokeSession(req.authSession.id, 'RELOGIN');
    const session = createSession(user.id, { ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null });
    audit.log(
      { action: 'AUTH_LOGIN_SUCCESS', actorId: user.id, actorRole: user.role, entityType: 'User', entityId: user.id, details: { ip: req.ip ?? null } },
      req,
    );
    return {
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
      mustChangePassword: toBool(user.must_change_password),
      csrfToken: session.csrfToken,
      landingPath: LANDING_PATHS[user.role],
      session,
    };
  });
}

export async function changeOwnPassword(currentPassword: string, newPassword: string, req: Request): Promise<void> {
  const me = findUserById(req.user!.id);
  if (!me) throw ApiError.unauthenticated();
  if (!(await verifyPassword(me.password_hash, currentPassword))) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', { field: 'currentPassword' }, 'Current password is incorrect.');
  }
  const v = checkPasswordPolicy(newPassword, me.email);
  if (v) {
    throw new ApiError(422, 'PASSWORD_POLICY', { fields: [{ path: 'newPassword', message: passwordViolationMessage(v), code: v }] }, passwordViolationMessage(v));
  }
  if (newPassword === currentPassword || (await verifyPassword(me.password_hash, newPassword))) {
    throw new ApiError(422, 'PASSWORD_REUSED', { fields: [{ path: 'newPassword', message: 'Choose a password different from the current one.', code: 'PASSWORD_REUSED' }] }, 'Choose a password different from the current one.');
  }
  const hash = await hashPassword(newPassword);
  db.transaction(() => {
    const now = clock.nowIso();
    db.run(`UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`, [hash, now, now, me.id]);
    revokeUserSessions(me.id, { exceptSessionId: req.authSession?.id, reason: 'PASSWORD_CHANGED' });
    audit.log({ action: 'AUTH_PASSWORD_CHANGED', entityType: 'User', entityId: me.id }, req);
  });
}
