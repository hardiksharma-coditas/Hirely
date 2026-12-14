// Auth core (sessions, CSRF, RBAC). M1 builds login/logout/password policy/lockout/user admin ON TOP of this.
//
// Session: opaque random token in an HttpOnly cookie ('sid'); only sha256(token) is stored in `sessions`.
// Idle timeout 60 min, absolute 12 h (config). Every authenticated request re-checks the user's
// active flag and role from the DB (spec 01 BR-5).
// CSRF: state-changing requests (POST/PUT/PATCH/DELETE) that carry a session must send header
// X-CSRF-Token = csrfTokenFor(session.id) (returned by GET /api/auth/me and by M1's login).

import { randomUUID } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import type { Request, RequestHandler, Response } from 'express';
import type { Role } from '../../../shared/enums';
import { hasPermission, type PermissionKey } from '../../../shared/permissions';
import { audit } from './audit';
import { clock } from './clock';
import { config } from './config';
import { hmacSign, randomToken, safeEqual, sha256Hex } from './crypto';
import { db, toBool } from './db';
import { ApiError } from './errors';
import type { AuthSession, AuthUser } from './http';
import { logger } from './logger';

// ───────── passwords ─────────

/** Argon2id hash (via @node-rs/argon2, prebuilt binaries). */
export function hashPassword(plain: string): Promise<string> {
  return argonHash(plain);
}

export async function verifyPassword(hash: string | null | undefined, plain: string): Promise<boolean> {
  if (!hash) return false;
  try {
    return await argonVerify(hash, plain);
  } catch {
    return false;
  }
}

// ───────── sessions ─────────

interface SessionJoinRow {
  session_id: string;
  user_id: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
  name: string;
  email: string;
  role: Role;
  active: number;
  must_change_password: number;
}

export function csrfTokenFor(sessionId: string): string {
  return hmacSign(`csrf:${sessionId}`);
}

export interface CreatedSession {
  /** Raw token — put it in the cookie (setSessionCookie) and nowhere else. */
  token: string;
  sessionId: string;
  csrfToken: string;
  expiresAt: string;
}

/** Create a session for a user (M1 login calls this after verifying the password). */
export function createSession(userId: string, meta: { ip?: string | null; userAgent?: string | null } = {}): CreatedSession {
  const token = randomToken(32);
  const id = randomUUID();
  const now = clock.now();
  const expiresAt = new Date(now.getTime() + config.session.absoluteHours * 3_600_000).toISOString();
  db.run(
    `INSERT INTO sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, userId, sha256Hex(token), now.toISOString(), now.toISOString(), expiresAt, meta.ip ?? null, (meta.userAgent ?? '').slice(0, 300) || null],
  );
  return { token, sessionId: id, csrfToken: csrfTokenFor(id), expiresAt };
}

export function revokeSession(sessionId: string, reason = 'LOGOUT'): void {
  db.run('UPDATE sessions SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL', [clock.nowIso(), reason, sessionId]);
}

/** Revoke all of a user's sessions (deactivation, role change, password change/reset). */
export function revokeUserSessions(userId: string, opts: { exceptSessionId?: string; reason?: string } = {}): number {
  return db.run(
    'UPDATE sessions SET revoked_at = ?, revoke_reason = ? WHERE user_id = ? AND revoked_at IS NULL AND id <> ?',
    [clock.nowIso(), opts.reason ?? 'REVOKED', userId, opts.exceptSessionId ?? ''],
  ).changes;
}

export function setSessionCookie(res: Response, token: string, expiresAt: string): void {
  res.cookie(config.session.cookieName, token, {
    httpOnly: true,
    secure: config.session.cookieSecure,
    sameSite: 'lax',
    path: '/',
    expires: new Date(expiresAt),
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(config.session.cookieName, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.session.cookieSecure });
}

/** Resolve the session cookie → req.user / req.authSession. Never rejects; requireAuth does that. */
export const sessionMiddleware: RequestHandler = (req, res, next) => {
  const token: string | undefined = req.cookies?.[config.session.cookieName];
  if (!token) return next();
  const row = db.get<SessionJoinRow>(
    `SELECT s.id AS session_id, s.user_id, s.created_at, s.last_seen_at, s.expires_at, s.revoked_at,
            u.name, u.email, u.role, u.active, u.must_change_password
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
    [sha256Hex(token)],
  );
  const now = clock.now();
  const idleLimit = config.session.idleMinutes * 60_000;
  const invalid =
    !row ||
    row.revoked_at !== null ||
    new Date(row.expires_at).getTime() <= now.getTime() ||
    now.getTime() - new Date(row.last_seen_at).getTime() >= idleLimit ||
    !toBool(row.active);
  if (invalid) {
    if (row && row.revoked_at === null) revokeSession(row.session_id, toBool(row.active) ? 'EXPIRED' : 'USER_INACTIVE');
    clearSessionCookie(res);
    return next();
  }
  // Throttle last_seen writes to once a minute.
  if (now.getTime() - new Date(row.last_seen_at).getTime() > 60_000) {
    db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [now.toISOString(), row.session_id]);
  }
  req.user = {
    id: row.user_id,
    name: row.name,
    email: row.email,
    role: row.role,
    active: true,
    mustChangePassword: toBool(row.must_change_password),
  };
  req.authSession = {
    id: row.session_id,
    userId: row.user_id,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
  };
  next();
};

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Reject unsafe requests that carry a session but no valid X-CSRF-Token (403 CSRF_INVALID). */
export const csrfMiddleware: RequestHandler = (req, _res, next) => {
  if (!UNSAFE_METHODS.has(req.method) || !req.authSession) return next();
  const header = req.get('x-csrf-token') ?? '';
  if (!header || !safeEqual(header, csrfTokenFor(req.authSession.id))) {
    return next(new ApiError(403, 'CSRF_INVALID'));
  }
  next();
};

/** 401 unless logged in. While must_change_password is set, only routes with allowPasswordChange pass (spec 01 BR-3). */
export function requireAuth(opts: { allowPasswordChange?: boolean } = {}): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) return next(new ApiError(401, 'UNAUTHENTICATED'));
    if (req.user.mustChangePassword && !opts.allowPasswordChange) return next(new ApiError(403, 'PASSWORD_CHANGE_REQUIRED'));
    next();
  };
}

/**
 * Route guard: logged in AND the user's role has ANY of the given permission keys (shared/permissions.ts).
 * 401 UNAUTHENTICATED · 403 PASSWORD_CHANGE_REQUIRED · 403 FORBIDDEN (audited as AUTH_ACCESS_DENIED).
 * Record-level "own"/"today" scoping is the module's job (return 404 outside scope).
 *
 *   router.get('/slots', requirePermission('slots.read'), handler);
 */
export function requirePermission(...keys: PermissionKey[]): RequestHandler {
  if (keys.length === 0) throw new Error('requirePermission needs at least one key');
  return (req, _res, next) => {
    if (!req.user) return next(new ApiError(401, 'UNAUTHENTICATED'));
    const selfOnly = keys.every((k) => k === 'auth.self');
    if (req.user.mustChangePassword && !selfOnly) return next(new ApiError(403, 'PASSWORD_CHANGE_REQUIRED'));
    if (!keys.some((k) => hasPermission(req.user!.role, k))) {
      try {
        audit.log(
          {
            action: 'AUTH_ACCESS_DENIED',
            entityType: 'User',
            entityId: req.user.id,
            details: { method: req.method, path: req.originalUrl.split('?')[0], required: keys },
          },
          req,
        );
      } catch (err) {
        logger.warn('could not audit access denial', { error: String(err) });
      }
      return next(new ApiError(403, 'FORBIDDEN', { required: keys }));
    }
    next();
  };
}

/** Convenience for handlers: the logged-in user (throws 401 if a guard was forgotten). */
export function currentUser(req: Request): AuthUser {
  if (!req.user) throw new ApiError(401, 'UNAUTHENTICATED');
  return req.user;
}

export type { AuthSession, AuthUser };
