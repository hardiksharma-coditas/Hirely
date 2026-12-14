// User data access + admin user-management rules (spec 01 §4.2, BR-8 – BR-11).
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { ApiError, audit, clock, db, hashPassword, revokeUserSessions, toBool, type Role } from '../../core';
import { cancelFutureFreeSlotsForInterviewer } from '../slots/service';
import { checkPasswordPolicy, generateTemporaryPassword, passwordViolationMessage } from './passwordPolicy';

export interface UserDbRow {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: number;
  password_hash: string | null;
  must_change_password: number;
  failed_login_count: number;
  first_failed_login_at: string | null;
  locked_until: string | null;
  last_login_at: string | null;
  password_changed_at: string | null;
  deactivated_at: string | null;
  deactivated_by: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  version: number;
}

export interface UserSummary {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: boolean;
  lastLoginAt: string | null;
  locked: boolean;
}

export interface UserDetail extends UserSummary {
  mustChangePassword: boolean;
  lockedUntil: string | null;
  createdAt: string;
  updatedAt: string;
  deactivatedAt: string | null;
  deactivatedBy: { id: string; name: string } | null;
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isLocked(row: Pick<UserDbRow, 'locked_until'>, now = clock.now()): boolean {
  return !!row.locked_until && new Date(row.locked_until).getTime() > now.getTime();
}

export function toSummary(row: UserDbRow): UserSummary {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    active: toBool(row.active),
    lastLoginAt: row.last_login_at,
    locked: isLocked(row),
  };
}

export function toDetail(row: UserDbRow): UserDetail {
  const by = row.deactivated_by ? db.get<{ id: string; name: string }>('SELECT id, name FROM users WHERE id = ?', [row.deactivated_by]) : undefined;
  return {
    ...toSummary(row),
    mustChangePassword: toBool(row.must_change_password),
    lockedUntil: isLocked(row) ? row.locked_until : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deactivatedAt: row.deactivated_at,
    deactivatedBy: by ?? null,
  };
}

export function findUserById(id: string): UserDbRow | undefined {
  return db.get<UserDbRow>('SELECT * FROM users WHERE id = ?', [id]);
}

export function findUserByEmail(email: string): UserDbRow | undefined {
  return db.get<UserDbRow>('SELECT * FROM users WHERE email = ?', [normaliseEmail(email)]);
}

export function requireUser(id: string): UserDbRow {
  const row = findUserById(id);
  if (!row) throw ApiError.notFound('USER_NOT_FOUND', undefined, 'User not found.');
  return row;
}

function emailTaken(email: string, exceptId?: string): boolean {
  return !!db.get('SELECT 1 FROM users WHERE email = ? AND id <> ?', [normaliseEmail(email), exceptId ?? '']);
}

function activeAdminCount(): number {
  return db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM users WHERE role = 'ADMIN' AND active = 1`)!.n;
}

export interface FutureRound {
  roundId: string;
  slotId: string;
  startAt: string;
  endAt: string;
}

/** SCHEDULED rounds of an interviewer whose slot has not ended yet (BR-9). No candidate data (D8). */
export function futureScheduledRounds(interviewerId: string): FutureRound[] {
  return db.all<FutureRound>(
    `SELECT r.id AS roundId, s.id AS slotId, s.start_at AS startAt, s.end_at AS endAt
       FROM interview_rounds r JOIN slots s ON s.id = r.slot_id
      WHERE s.interviewer_id = ? AND r.status = 'SCHEDULED' AND s.end_at > ?
      ORDER BY s.start_at`,
    [interviewerId, clock.nowIso()],
  );
}

function assertNoFutureRounds(user: UserDbRow): void {
  if (user.role !== 'INTERVIEWER') return;
  const rounds = futureScheduledRounds(user.id);
  if (rounds.length > 0) {
    throw ApiError.conflict(
      'USER_HAS_FUTURE_ROUNDS',
      { count: rounds.length, rounds },
      `This interviewer has ${rounds.length} upcoming scheduled round(s). HR must reschedule or cancel them first.`,
    );
  }
}

/** Validate an admin-typed temporary password, or generate one. */
function resolveTemporaryPassword(given: string | undefined, email: string): string {
  if (given === undefined || given === '') return generateTemporaryPassword();
  const v = checkPasswordPolicy(given, email);
  if (v) throw new ApiError(422, 'PASSWORD_POLICY', { fields: [{ path: 'temporaryPassword', message: passwordViolationMessage(v), code: v }] }, passwordViolationMessage(v));
  return given;
}

// ───────── list ─────────

export interface ListUsersQuery {
  q?: string;
  role?: Role;
  active?: boolean;
  page: number;
  pageSize: number;
  sort?: string;
}

const SORTS: Record<string, string> = {
  name: 'name COLLATE NOCASE',
  email: 'email',
  role: 'role',
  lastLoginAt: 'last_login_at',
  createdAt: 'created_at',
};

export function listUsers(q: ListUsersQuery): { items: UserSummary[]; total: number; page: number; pageSize: number } {
  const where: string[] = [];
  const params: Record<string, string | number> = {};
  if (q.q) {
    where.push(`(name LIKE :q ESCAPE '\\' OR email LIKE :q ESCAPE '\\')`);
    params.q = `%${q.q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  }
  if (q.role) (where.push('role = :role'), (params.role = q.role));
  if (q.active !== undefined) (where.push('active = :active'), (params.active = q.active ? 1 : 0));
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  let sortKey = q.sort ?? 'name';
  let dir = 'ASC';
  if (sortKey.startsWith('-')) (sortKey = sortKey.slice(1), (dir = 'DESC'));
  const order = SORTS[sortKey] ?? SORTS.name;
  const total = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM users ${whereSql}`, params)!.n;
  const rows = db.all<UserDbRow>(
    `SELECT * FROM users ${whereSql} ORDER BY ${order} ${dir}, id LIMIT :limit OFFSET :offset`,
    { ...params, limit: q.pageSize, offset: (q.page - 1) * q.pageSize },
  );
  return { items: rows.map(toSummary), total, page: q.page, pageSize: q.pageSize };
}

// ───────── create ─────────

export async function createUserByAdmin(
  input: { name: string; email: string; role: Role; temporaryPassword?: string },
  req: Request,
): Promise<{ user: UserDetail; temporaryPassword: string }> {
  const actorId = req.user!.id;
  const email = normaliseEmail(input.email);
  if (emailTaken(email)) throw ApiError.conflict('EMAIL_TAKEN', { field: 'email' }, 'A user with this email already exists.');
  const temporaryPassword = resolveTemporaryPassword(input.temporaryPassword, email);
  const hash = await hashPassword(temporaryPassword);
  const id = randomUUID();
  db.transaction(() => {
    if (emailTaken(email)) throw ApiError.conflict('EMAIL_TAKEN', { field: 'email' }, 'A user with this email already exists.');
    const now = clock.nowIso();
    db.run(
      `INSERT INTO users (id, name, email, role, active, password_hash, must_change_password, password_changed_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, 1, ?, ?, ?, ?)`,
      [id, input.name, email, input.role, hash, now, actorId, now, now],
    );
    audit.log({ action: 'USER_CREATED', entityType: 'User', entityId: id, summary: `User created: ${input.name} (${input.role})`, details: { name: input.name, role: input.role } }, req);
  });
  return { user: toDetail(requireUser(id)), temporaryPassword };
}

// ───────── update ─────────

export function updateUserByAdmin(id: string, input: { name?: string; email?: string; role?: Role }, req: Request): UserDetail {
  const actorId = req.user!.id;
  return db.transaction(() => {
    const user = requireUser(id);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const name = input.name ?? user.name;
    const email = input.email !== undefined ? normaliseEmail(input.email) : user.email;
    const role = input.role ?? user.role;
    if (name !== user.name) changes.name = { from: user.name, to: name };
    const emailChanged = email !== user.email;
    const roleChanged = role !== user.role;

    if (roleChanged) {
      if (user.id === actorId) throw ApiError.conflict('SELF_ROLE_CHANGE', undefined, 'You cannot change your own role.');
      if (user.role === 'ADMIN' && toBool(user.active) && activeAdminCount() <= 1) {
        throw ApiError.conflict('LAST_ADMIN', undefined, 'There must always be at least one active admin.');
      }
      assertNoFutureRounds(user);
    }
    if (emailChanged && emailTaken(email, user.id)) throw ApiError.conflict('EMAIL_TAKEN', { field: 'email' }, 'A user with this email already exists.');

    if (!emailChanged && !roleChanged && !changes.name) return toDetail(user);

    db.run(`UPDATE users SET name = ?, email = ?, role = ?, updated_at = ?, version = version + 1 WHERE id = ?`, [name, email, role, clock.nowIso(), id]);

    if (changes.name || emailChanged) {
      // Email values are kept out of the audit row (core deny-list); record that it changed.
      audit.log(
        { action: 'USER_UPDATED', entityType: 'User', entityId: id, details: { changes, emailChanged } },
        req,
      );
    }
    let slotsCancelled = 0;
    if (roleChanged) {
      // A user who is no longer an interviewer must not keep bookable slots.
      if (user.role === 'INTERVIEWER') slotsCancelled = cancelFutureFreeSlotsForInterviewer(id, actorId);
      audit.log(
        { action: 'USER_ROLE_CHANGED', entityType: 'User', entityId: id, summary: `Role changed: ${user.role} → ${role}`, details: { from: user.role, to: role, slotsCancelled } },
        req,
      );
    }
    if (roleChanged || emailChanged) revokeUserSessions(id, { reason: roleChanged ? 'ROLE_CHANGED' : 'EMAIL_CHANGED' });
    return toDetail(requireUser(id));
  });
}

// ───────── deactivate / reactivate ─────────

export function deactivateUser(id: string, reason: string | undefined, req: Request): UserDetail & { slotsCancelled: number } {
  const actorId = req.user!.id;
  return db.transaction(() => {
    const user = requireUser(id);
    if (user.id === actorId) throw ApiError.conflict('SELF_DEACTIVATE', undefined, 'You cannot deactivate your own account.');
    if (!toBool(user.active)) throw ApiError.conflict('ALREADY_INACTIVE', undefined, 'This user is already inactive.');
    if (user.role === 'ADMIN' && activeAdminCount() <= 1) throw ApiError.conflict('LAST_ADMIN', undefined, 'There must always be at least one active admin.');
    assertNoFutureRounds(user);
    const now = clock.nowIso();
    db.run(`UPDATE users SET active = 0, deactivated_at = ?, deactivated_by = ?, updated_at = ?, version = version + 1 WHERE id = ?`, [now, actorId, now, id]);
    revokeUserSessions(id, { reason: 'USER_DEACTIVATED' });
    const slotsCancelled = user.role === 'INTERVIEWER' ? cancelFutureFreeSlotsForInterviewer(id, actorId) : 0;
    audit.log({ action: 'USER_DEACTIVATED', entityType: 'User', entityId: id, details: { reason: reason ?? null, slotsCancelled } }, req);
    return { ...toDetail(requireUser(id)), slotsCancelled };
  });
}

export function reactivateUser(id: string, req: Request): UserDetail {
  return db.transaction(() => {
    const user = requireUser(id);
    if (toBool(user.active)) throw ApiError.conflict('ALREADY_ACTIVE', undefined, 'This user is already active.');
    const now = clock.nowIso();
    db.run(`UPDATE users SET active = 1, deactivated_at = NULL, deactivated_by = NULL, updated_at = ?, version = version + 1 WHERE id = ?`, [now, id]);
    audit.log({ action: 'USER_REACTIVATED', entityType: 'User', entityId: id }, req);
    return toDetail(requireUser(id));
  });
}

// ───────── reset password / unlock ─────────

export async function resetPassword(id: string, given: string | undefined, req: Request): Promise<{ temporaryPassword: string }> {
  const user = requireUser(id);
  if (!toBool(user.active)) throw ApiError.conflict('USER_INACTIVE', undefined, 'Reactivate the user before resetting their password.');
  const temporaryPassword = resolveTemporaryPassword(given, user.email);
  const hash = await hashPassword(temporaryPassword);
  db.transaction(() => {
    const now = clock.nowIso();
    db.run(
      `UPDATE users SET password_hash = ?, must_change_password = 1, password_changed_at = ?, failed_login_count = 0,
              first_failed_login_at = NULL, locked_until = NULL, updated_at = ?, version = version + 1 WHERE id = ?`,
      [hash, now, now, id],
    );
    revokeUserSessions(id, { reason: 'PASSWORD_RESET' });
    audit.log({ action: 'USER_PASSWORD_RESET', entityType: 'User', entityId: id }, req);
  });
  return { temporaryPassword };
}

export function unlockUser(id: string, req: Request): void {
  db.transaction(() => {
    requireUser(id);
    db.run(`UPDATE users SET failed_login_count = 0, first_failed_login_at = NULL, locked_until = NULL, updated_at = ?, version = version + 1 WHERE id = ?`, [clock.nowIso(), id]);
    audit.log({ action: 'USER_UNLOCKED', entityType: 'User', entityId: id }, req);
  });
}

/** Directory lookup (spec 01 §4.4): active interviewers, id + name only. */
export function listActiveInterviewers(): Array<{ id: string; name: string }> {
  return db.all<{ id: string; name: string }>(`SELECT id, name FROM users WHERE role = 'INTERVIEWER' AND active = 1 ORDER BY name COLLATE NOCASE, id`);
}
