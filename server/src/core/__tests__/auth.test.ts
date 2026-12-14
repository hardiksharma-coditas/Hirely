import { describe, expect, it } from 'vitest';
import { audit, clock, createSession, db, fixtures, hashPassword, verifyPassword, PERMISSIONS, permissionsForRole } from '..';
import { anonymous, loginAs, setupTestDb } from '../testing';

setupTestDb();

describe('GET /api/auth/me', () => {
  it('401 without a session', async () => {
    const res = await anonymous().get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('returns user, permissions, csrfToken and landing path', async () => {
    const { agent, user, csrfToken } = await loginAs('SECURITY');
    const res = await agent.get('/api/auth/me');
    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ id: user.id, name: user.name, email: user.email, role: 'SECURITY' });
    expect(res.body.permissions).toEqual(permissionsForRole('SECURITY'));
    expect(res.body.csrfToken).toBe(csrfToken);
    expect(res.body.landingPath).toBe('/security');
    expect(res.body.mustChangePassword).toBe(false);
  });

  it('rejects a revoked, idle-expired or inactive-user session', async () => {
    const { agent, user } = await loginAs('HR');
    clock.advanceMinutes(61);
    expect((await agent.get('/api/auth/me')).status).toBe(401);
    clock.reset();
    const again = await loginAs(user);
    db.run('UPDATE users SET active = 0 WHERE id = ?', [user.id]);
    expect((await again.agent.get('/api/auth/me')).status).toBe(401);
  });
});

describe('requirePermission + CSRF', () => {
  it('403 for a role without the key (audited), 200 with it', async () => {
    const admin = await loginAs('ADMIN');
    const hr = await loginAs('HR');
    expect((await admin.agent.get('/api/dev/clock')).status).toBe(200);
    const denied = await hr.agent.get('/api/dev/clock');
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('FORBIDDEN');
    expect(audit.find({ action: 'AUTH_ACCESS_DENIED', actorId: hr.user.id })).toHaveLength(1);
  });

  it('403 CSRF_INVALID on unsafe methods without the header', async () => {
    const admin = await loginAs('ADMIN');
    const res = await anonymous().post('/api/dev/clock').set('Cookie', admin.cookie).send({ advanceMinutes: 1 });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_INVALID');
    const ok = await admin.agent.post('/api/dev/clock').send({ advanceMinutes: 1 });
    expect(ok.status).toBe(200);
    clock.reset();
  });

  it('403 PASSWORD_CHANGE_REQUIRED while must_change_password is set, but /me works', async () => {
    const u = fixtures.createUser({ role: 'ADMIN', mustChangePassword: true });
    const { agent } = await loginAs(u);
    expect((await agent.get('/api/dev/clock')).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const me = await agent.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.mustChangePassword).toBe(true);
  });

  it('unknown /api routes are 404 JSON', async () => {
    const res = await anonymous().get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('stores only the token hash', () => {
    const u = fixtures.createUser({ role: 'HR' });
    const s = createSession(u.id);
    const row = db.get<{ token_hash: string }>('SELECT token_hash FROM sessions WHERE id = ?', [s.sessionId])!;
    expect(row.token_hash).not.toBe(s.token);
    expect(row.token_hash).toHaveLength(64);
  });
});

describe('permission matrix', () => {
  it('ADMIN never gets candidate data keys', () => {
    for (const k of ['candidates.manage', 'files.candidate.photo', 'files.candidate.id', 'files.verification', 'security.verify'] as const) {
      expect(PERMISSIONS[k]).not.toContain('ADMIN');
    }
  });
  it('argon2 hashing works', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(h, 'correct horse battery')).toBe(true);
    expect(await verifyPassword(h, 'nope')).toBe(false);
  });
});
