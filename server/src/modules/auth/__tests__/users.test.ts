import { describe, expect, it } from 'vitest';
import { audit, clock, db, fixtures } from '../../../core';
import { createTestApp, createTestUser, loginAs, setupTestDb } from '../../../core/testing';
import { loginViaApi, userWithPassword } from './helpers';

setupTestDb();

const inHours = (h: number) => new Date(clock.now().getTime() + h * 3_600_000).toISOString();

describe('admin user management (AC 8–12)', () => {
  it('creates a user with a one-time generated temporary password that must be changed', async () => {
    const app = createTestApp();
    const admin = await loginAs('ADMIN', { app });
    const res = await admin.agent.post('/api/admin/users').send({ name: '  New Guard ', email: 'New.Guard@Example.test', role: 'SECURITY' });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ name: 'New Guard', email: 'new.guard@example.test', role: 'SECURITY', active: true, mustChangePassword: true });
    expect(res.body.temporaryPassword.replace(/-/g, '').length).toBeGreaterThanOrEqual(16);
    expect(JSON.stringify(res.body.user)).not.toMatch(/hash/i);

    const created = audit.find({ action: 'USER_CREATED', entityId: res.body.user.id });
    expect(created).toHaveLength(1);
    expect(JSON.stringify(created)).not.toContain(res.body.temporaryPassword);

    const { res: login, agent } = await loginViaApi(app, 'new.guard@example.test', res.body.temporaryPassword);
    expect(login.status).toBe(200);
    expect(login.body.mustChangePassword).toBe(true);
    expect((await agent.get('/api/users/interviewers')).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    // The one-time password is not retrievable afterwards.
    const detail = await admin.agent.get(`/api/admin/users/${res.body.user.id}`);
    expect(JSON.stringify(detail.body)).not.toContain(res.body.temporaryPassword);
  });

  it('accepts an admin-typed temporary password only if it meets the policy', async () => {
    const admin = await loginAs('ADMIN');
    const bad = await admin.agent.post('/api/admin/users').send({ name: 'A', email: 'a@example.test', role: 'HR', temporaryPassword: 'short' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('PASSWORD_POLICY');
    const ok = await admin.agent.post('/api/admin/users').send({ name: 'A', email: 'a@example.test', role: 'HR', temporaryPassword: 'typed by the admin' });
    expect(ok.status).toBe(201);
    expect(ok.body.temporaryPassword).toBe('typed by the admin');
  });

  it('validates name, email and role (422 with field details)', async () => {
    const admin = await loginAs('ADMIN');
    const res = await admin.agent.post('/api/admin/users').send({ name: '', email: 'not-an-email', role: 'BOSS' });
    expect(res.status).toBe(422);
    const paths = res.body.error.details.fields.map((f: { path: string }) => f.path).sort();
    expect(paths).toEqual(['email', 'name', 'role']);
  });

  it('409 EMAIL_TAKEN in any case, including inactive accounts (AC 9)', async () => {
    const admin = await loginAs('ADMIN');
    createTestUser('HR', { email: 'taken@example.test', active: false });
    const res = await admin.agent.post('/api/admin/users').send({ name: 'Dup', email: 'TAKEN@example.test', role: 'HR' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
    const other = createTestUser('HR');
    const patch = await admin.agent.patch(`/api/admin/users/${other.id}`).send({ email: 'Taken@Example.test' });
    expect(patch.status).toBe(409);
    expect(patch.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('lists with search, role/status filters and pagination', async () => {
    const admin = await loginAs('ADMIN');
    createTestUser('HR', { name: 'Zed Hr' });
    createTestUser('INTERVIEWER', { name: 'Zara Interviewer' });
    createTestUser('INTERVIEWER', { name: 'Old Interviewer', active: false });
    const all = await admin.agent.get('/api/admin/users').query({ pageSize: 2 });
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ total: 4, page: 1, pageSize: 2 });
    expect(all.body.items).toHaveLength(2);
    const q = await admin.agent.get('/api/admin/users').query({ q: 'za' });
    expect(q.body.items.map((u: { name: string }) => u.name)).toEqual(['Zara Interviewer']);
    const inactive = await admin.agent.get('/api/admin/users').query({ role: 'INTERVIEWER', active: 'false' });
    expect(inactive.body.items.map((u: { name: string }) => u.name)).toEqual(['Old Interviewer']);
    expect(inactive.body.items[0]).toEqual(expect.objectContaining({ active: false, locked: false, lastLoginAt: null }));
    expect((await admin.agent.get('/api/admin/users').query({ pageSize: 101 })).status).toBe(422);
  });

  it('404 USER_NOT_FOUND for unknown or malformed ids', async () => {
    const admin = await loginAs('ADMIN');
    expect((await admin.agent.get('/api/admin/users/00000000-0000-4000-8000-000000000000')).body.error.code).toBe('USER_NOT_FOUND');
    expect((await admin.agent.get('/api/admin/users/nope')).status).toBe(404);
  });

  it('edits name/email/role; role or email change revokes sessions; audited', async () => {
    const app = createTestApp();
    const admin = await loginAs('ADMIN', { app });
    const u = await userWithPassword('HR');
    const s = await loginViaApi(app, u.email);

    const rename = await admin.agent.patch(`/api/admin/users/${u.id}`).send({ name: 'Renamed' });
    expect(rename.status).toBe(200);
    expect(rename.body.name).toBe('Renamed');
    expect((await s.agent.get('/api/auth/me')).status).toBe(200); // name change keeps sessions

    const role = await admin.agent.patch(`/api/admin/users/${u.id}`).send({ role: 'SECURITY' });
    expect(role.status).toBe(200);
    expect(role.body.role).toBe('SECURITY');
    expect((await s.agent.get('/api/auth/me')).status).toBe(401);

    const again = await loginViaApi(app, u.email);
    expect(again.res.body.landingPath).toBe('/security');
    await admin.agent.patch(`/api/admin/users/${u.id}`).send({ email: 'changed@example.test' });
    expect((await again.agent.get('/api/auth/me')).status).toBe(401);

    expect(audit.find({ action: 'USER_UPDATED', entityId: u.id })).toHaveLength(2);
    const rc = audit.find({ action: 'USER_ROLE_CHANGED', entityId: u.id });
    expect(rc[0].details).toMatchObject({ from: 'HR', to: 'SECURITY' });
  });

  it('protects self: SELF_ROLE_CHANGE / SELF_DEACTIVATE (AC 10)', async () => {
    const admin = await loginAs('ADMIN');
    const selfRole = await admin.agent.patch(`/api/admin/users/${admin.user.id}`).send({ role: 'HR' });
    expect(selfRole.status).toBe(409);
    expect(selfRole.body.error.code).toBe('SELF_ROLE_CHANGE');
    const selfDeact = await admin.agent.post(`/api/admin/users/${admin.user.id}/deactivate`).send({});
    expect(selfDeact.status).toBe(409);
    expect(selfDeact.body.error.code).toBe('SELF_DEACTIVATE');
  });

  it('allows demoting/deactivating another admin while an active admin remains', async () => {
    const admin = await loginAs('ADMIN');
    const other = createTestUser('ADMIN');
    const other2 = createTestUser('ADMIN');
    expect((await admin.agent.patch(`/api/admin/users/${other.id}`).send({ role: 'HR' })).status).toBe(200);
    expect((await admin.agent.post(`/api/admin/users/${other2.id}/deactivate`).send({})).status).toBe(200);
  });

  it('409 LAST_ADMIN when the target is the only active admin (rule enforced in the service)', async () => {
    // Over HTTP the acting admin is itself an active admin, so this only triggers when the actor's own
    // row stopped counting (e.g. a concurrent change). Exercise the rule directly.
    const { updateUserByAdmin, deactivateUser } = await import('../users');
    const lone = createTestUser('ADMIN');
    const ghost = createTestUser('ADMIN', { active: false });
    const req = { user: { id: ghost.id, role: 'ADMIN' }, get: () => undefined } as never;
    expect(() => updateUserByAdmin(lone.id, { role: 'HR' }, req)).toThrowError(expect.objectContaining({ code: 'LAST_ADMIN' }));
    expect(() => deactivateUser(lone.id, undefined, req)).toThrowError(expect.objectContaining({ code: 'LAST_ADMIN' }));
    expect(db.get('SELECT role, active FROM users WHERE id = ?', [lone.id])).toEqual({ role: 'ADMIN', active: 1 });
  });

  it('deactivation revokes sessions; reactivation restores login; audited (AC 8, 12)', async () => {
    const app = createTestApp();
    const admin = await loginAs('ADMIN', { app });
    const u = await userWithPassword('SECURITY');
    const s = await loginViaApi(app, u.email);
    const res = await admin.agent.post(`/api/admin/users/${u.id}/deactivate`).send({ reason: 'Contract ended' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ active: false, deactivatedBy: { id: admin.user.id } });
    expect((await s.agent.get('/api/auth/me')).status).toBe(401);
    expect((await loginViaApi(app, u.email)).res.status).toBe(401);
    expect((await admin.agent.post(`/api/admin/users/${u.id}/deactivate`).send({})).body.error.code).toBe('ALREADY_INACTIVE');
    expect((await admin.agent.post(`/api/admin/users/${u.id}/reset-password`).send({})).body.error.code).toBe('USER_INACTIVE');

    const re = await admin.agent.post(`/api/admin/users/${u.id}/reactivate`);
    expect(re.status).toBe(200);
    expect(re.body).toMatchObject({ active: true, deactivatedAt: null, deactivatedBy: null });
    expect((await admin.agent.post(`/api/admin/users/${u.id}/reactivate`)).body.error.code).toBe('ALREADY_ACTIVE');
    expect((await loginViaApi(app, u.email)).res.status).toBe(200);
    expect(audit.find({ action: 'USER_DEACTIVATED', entityId: u.id })[0].details).toMatchObject({ reason: 'Contract ended' });
    expect(audit.find({ action: 'USER_REACTIVATED', entityId: u.id })).toHaveLength(1);
  });

  it('reset password returns a one-time password, forces change and revokes sessions', async () => {
    const app = createTestApp();
    const admin = await loginAs('ADMIN', { app });
    const u = await userWithPassword('HR');
    const s = await loginViaApi(app, u.email);
    const res = await admin.agent.post(`/api/admin/users/${u.id}/reset-password`).send({});
    expect(res.status).toBe(200);
    expect(typeof res.body.temporaryPassword).toBe('string');
    expect((await s.agent.get('/api/auth/me')).status).toBe(401);
    const relog = await loginViaApi(app, u.email, res.body.temporaryPassword);
    expect(relog.res.body.mustChangePassword).toBe(true);
    const a = audit.find({ action: 'USER_PASSWORD_RESET', entityId: u.id });
    expect(a).toHaveLength(1);
    expect(JSON.stringify(a)).not.toContain(res.body.temporaryPassword);
  });

  it('blocks deactivating / re-roling an interviewer with future SCHEDULED rounds (BR-9, AC 11)', async () => {
    const admin = await loginAs('ADMIN');
    const hr = createTestUser('HR');
    const iv = createTestUser('INTERVIEWER');
    const slot = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const cand = fixtures.createCandidate({ createdBy: hr.id, withFiles: false });
    const round = fixtures.bookRound({ candidateId: cand.id, slotId: slot.id, bookedBy: hr.id });

    const res = await admin.agent.post(`/api/admin/users/${iv.id}/deactivate`).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('USER_HAS_FUTURE_ROUNDS');
    expect(res.body.error.details.count).toBe(1);
    expect(res.body.error.details.rounds[0].roundId).toBe(round.id);
    expect(JSON.stringify(res.body)).not.toContain(cand.full_name);

    const fr = await admin.agent.get(`/api/admin/users/${iv.id}/future-rounds`);
    expect(fr.body.count).toBe(1);

    const rr = await admin.agent.patch(`/api/admin/users/${iv.id}`).send({ role: 'HR' });
    expect(rr.status).toBe(409);
    expect(rr.body.error.code).toBe('USER_HAS_FUTURE_ROUNDS');

    fixtures.cancelRound({ roundId: round.id, by: hr.id });
    const free2 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(48) });
    const past = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(-48) });
    const ok = await admin.agent.post(`/api/admin/users/${iv.id}/deactivate`).send({});
    expect(ok.status).toBe(200);
    expect(ok.body.slotsCancelled).toBe(2);
    const statuses = db.all<{ id: string; status: string }>('SELECT id, status FROM slots WHERE interviewer_id = ?', [iv.id]);
    const byId = Object.fromEntries(statuses.map((s) => [s.id, s.status]));
    expect(byId[slot.id]).toBe('CANCELLED');
    expect(byId[free2.id]).toBe('CANCELLED');
    expect(byId[past.id]).toBe('FREE');
    expect(audit.find({ action: 'SLOT_CANCELLED' }).length).toBeGreaterThanOrEqual(2);
    expect(audit.find({ action: 'USER_DEACTIVATED', entityId: iv.id })[0].details).toMatchObject({ slotsCancelled: 2 });
  });
});

describe('GET /api/users/interviewers', () => {
  it('lists active interviewers only, id + name, no emails', async () => {
    const hr = await loginAs('HR');
    const a = createTestUser('INTERVIEWER', { name: 'Bina' });
    createTestUser('INTERVIEWER', { name: 'Gone', active: false });
    createTestUser('SECURITY', { name: 'Guard' });
    const res = await hr.agent.get('/api/users/interviewers');
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: a.id, name: 'Bina' }]);
    const iv = await loginAs(a);
    expect((await iv.agent.get('/api/users/interviewers')).status).toBe(200);
  });
});
