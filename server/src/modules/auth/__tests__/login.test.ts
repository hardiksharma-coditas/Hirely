import { describe, expect, it } from 'vitest';
import { audit, clock, config, db } from '../../../core';
import { anonymous, createTestApp, loginAs, setupTestDb } from '../../../core/testing';
import { checkPasswordPolicy, generateTemporaryPassword } from '../passwordPolicy';
import { loginViaApi, PASSWORD, userWithPassword } from './helpers';

setupTestDb();

describe('POST /api/auth/login', () => {
  it('logs in, sets an HttpOnly cookie and returns the landing path per role (AC 1)', async () => {
    const expected = { ADMIN: '/admin', HR: '/hr', INTERVIEWER: '/interviewer', SECURITY: '/security' } as const;
    const app = createTestApp();
    for (const role of Object.keys(expected) as Array<keyof typeof expected>) {
      const u = await userWithPassword(role);
      const { res, agent, setCookie } = await loginViaApi(app, u.email);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ user: { id: u.id, role }, mustChangePassword: false, landingPath: expected[role] });
      expect(typeof res.body.csrfToken).toBe('string');
      const sid = setCookie.find((c) => c.startsWith('sid='))!;
      expect(sid).toMatch(/HttpOnly/i);
      expect(sid).toMatch(/SameSite=Lax/i);
      const me = await agent.get('/api/auth/me');
      expect(me.status).toBe(200);
      expect(me.body.user.id).toBe(u.id);
    }
    expect(audit.find({ action: 'AUTH_LOGIN_SUCCESS' })).toHaveLength(4);
  });

  it('sets a Secure cookie when configured (production)', async () => {
    const prev = config.session.cookieSecure;
    config.session.cookieSecure = true;
    try {
      const u = await userWithPassword('HR');
      const { setCookie } = await loginViaApi(createTestApp(), u.email);
      expect(setCookie.find((c) => c.startsWith('sid='))).toMatch(/Secure/);
    } finally {
      config.session.cookieSecure = prev;
    }
  });

  it('treats email case and spaces as the same account', async () => {
    const u = await userWithPassword('HR', { email: 'mixed.case@example.test' });
    const { res } = await loginViaApi(createTestApp(), '  Mixed.CASE@Example.test ');
    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(u.id);
  });

  it('returns the same 401 for unknown email, wrong password and inactive user (AC 2)', async () => {
    const app = createTestApp();
    const active = await userWithPassword('HR');
    const inactive = await userWithPassword('HR', { active: false });
    const a = (await loginViaApi(app, 'nobody@example.test')).res;
    const b = (await loginViaApi(app, active.email, 'wrong password here')).res;
    const c = (await loginViaApi(app, inactive.email)).res;
    for (const r of [a, b, c]) {
      expect(r.status).toBe(401);
      expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(r.headers['set-cookie']).toBeUndefined();
    }
    expect(new Set([a, b, c].map((r) => r.body.error.message)).size).toBe(1);
    const failures = audit.find({ action: 'AUTH_LOGIN_FAILED' });
    expect(failures.map((f) => f.details?.reason).sort()).toEqual(['INACTIVE', 'UNKNOWN_EMAIL', 'WRONG_PASSWORD']);
    const unknown = failures.find((f) => f.details?.reason === 'UNKNOWN_EMAIL')!;
    expect(unknown.actor_user_id).toBeNull();
    expect(unknown.details?.attemptedEmail).toBe('nobody@example.test');
  });

  it('locks after 5 failures in 15 min; correct password still gets 423 until expiry (AC 3)', async () => {
    const app = createTestApp();
    const u = await userWithPassword('SECURITY');
    for (let i = 0; i < 5; i++) expect((await loginViaApi(app, u.email, 'nope nope nope')).res.status).toBe(401);
    const locked = (await loginViaApi(app, u.email)).res;
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
    expect(locked.body.error.details.lockedUntil).toBeTruthy();
    expect(audit.find({ action: 'AUTH_ACCOUNT_LOCKED', entityId: u.id })).toHaveLength(1);
    clock.advanceMinutes(16);
    expect((await loginViaApi(app, u.email)).res.status).toBe(200);
  });

  it('does not lock when failures are spread beyond the 15-minute window', async () => {
    const app = createTestApp();
    const u = await userWithPassword('HR');
    for (let i = 0; i < 4; i++) await loginViaApi(app, u.email, 'nope nope nope');
    clock.advanceMinutes(16);
    await loginViaApi(app, u.email, 'nope nope nope');
    expect((await loginViaApi(app, u.email)).res.status).toBe(200);
  });

  it('admin unlock clears the lockout', async () => {
    const app = createTestApp();
    const u = await userWithPassword('HR');
    for (let i = 0; i < 5; i++) await loginViaApi(app, u.email, 'nope nope nope');
    expect((await loginViaApi(app, u.email)).res.status).toBe(423);
    const admin = await loginAs('ADMIN', { app });
    const detail = await admin.agent.get(`/api/admin/users/${u.id}`);
    expect(detail.body.locked).toBe(true);
    expect((await admin.agent.post(`/api/admin/users/${u.id}/unlock`)).status).toBe(204);
    expect(audit.find({ action: 'USER_UNLOCKED', entityId: u.id })).toHaveLength(1);
    expect((await loginViaApi(app, u.email)).res.status).toBe(200);
  });

  it('rate-limits login attempts per IP (429)', async () => {
    const app = createTestApp();
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await anonymous(app).post('/api/auth/login').send({ email: `x${i}@example.test`, password: 'whatever12345' })).status;
    expect(last).toBe(429);
  });

  it('issues a new session token at login and revokes the one presented (no fixation)', async () => {
    const app = createTestApp();
    const u = await userWithPassword('HR');
    const first = await loginViaApi(app, u.email);
    const second = await first.agent.post('/api/auth/login').send({ email: u.email, password: PASSWORD });
    expect(second.status).toBe(200);
    expect((await anonymous(app).get('/api/auth/me').set('Cookie', first.cookie)).status).toBe(401);
    const newSid = ([] as string[]).concat(second.headers['set-cookie'] ?? []).find((c) => c.startsWith('sid='))!.split(';')[0];
    expect(newSid).not.toBe(first.cookie);
    expect((await anonymous(app).get('/api/auth/me').set('Cookie', newSid)).status).toBe(200);
  });

  it('never returns or stores the plaintext password; hash is Argon2id (AC 7)', async () => {
    const app = createTestApp();
    const u = await userWithPassword('ADMIN');
    const { res, agent } = await loginViaApi(app, u.email);
    const row = db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [u.id])!;
    expect(row.password_hash).not.toContain(PASSWORD);
    expect(row.password_hash.startsWith('$argon2id$')).toBe(true);
    const bodies = [res.body, (await agent.get('/api/auth/me')).body, (await agent.get(`/api/admin/users/${u.id}`)).body, (await agent.get('/api/admin/users')).body];
    for (const b of bodies) {
      const s = JSON.stringify(b);
      expect(s).not.toContain('argon2');
      expect(s).not.toContain('password_hash');
      expect(s).not.toContain(PASSWORD);
    }
    const auditDump = JSON.stringify(audit.find());
    expect(auditDump).not.toContain(PASSWORD);
    expect(auditDump).not.toContain('argon2');
  });
});

describe('POST /api/auth/logout', () => {
  it('revokes the session; the old cookie gets 401 (AC 4)', async () => {
    const app = createTestApp();
    const u = await userWithPassword('INTERVIEWER');
    const { agent } = await loginViaApi(app, u.email);
    const out = await agent.post('/api/auth/logout');
    expect(out.status).toBe(204);
    expect((await agent.get('/api/auth/me')).status).toBe(401);
    expect(audit.find({ action: 'AUTH_LOGOUT' })).toHaveLength(1);
  });

  it('requires a CSRF token', async () => {
    const app = createTestApp();
    const u = await userWithPassword('HR');
    const { cookie } = await loginViaApi(app, u.email);
    const res = await anonymous(app).post('/api/auth/logout').set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_INVALID');
  });

  it('401 without a session', async () => {
    expect((await anonymous().post('/api/auth/logout')).status).toBe(401);
  });
});

describe('session expiry (AC 5)', () => {
  it('idle > 60 min or older than 12 h → 401', async () => {
    const app = createTestApp();
    const u = await userWithPassword('SECURITY');
    const a = await loginViaApi(app, u.email);
    clock.advanceMinutes(61);
    expect((await a.agent.get('/api/auth/me')).status).toBe(401);
    clock.reset();
    const b = await loginViaApi(app, u.email);
    for (let i = 0; i < 13; i++) {
      clock.advanceMinutes(59);
      await b.agent.get('/api/auth/me');
    }
    expect((await b.agent.get('/api/auth/me')).status).toBe(401);
  });
});

describe('must change password (BR-3, AC 6)', () => {
  it('blocks other APIs until changed, then revokes other sessions', async () => {
    const app = createTestApp();
    const u = await userWithPassword('ADMIN', { mustChangePassword: true });
    const first = await loginViaApi(app, u.email);
    expect(first.res.body.mustChangePassword).toBe(true);
    const other = await loginViaApi(app, u.email);

    const blocked = await first.agent.get('/api/admin/users');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    expect((await first.agent.get('/api/auth/me')).body.mustChangePassword).toBe(true);

    const wrong = await first.agent.post('/api/auth/change-password').send({ currentPassword: 'not it at all', newPassword: 'a brand new passphrase' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');

    const weak = await first.agent.post('/api/auth/change-password').send({ currentPassword: PASSWORD, newPassword: 'short' });
    expect(weak.status).toBe(422);
    expect(weak.body.error.code).toBe('PASSWORD_POLICY');

    const reused = await first.agent.post('/api/auth/change-password').send({ currentPassword: PASSWORD, newPassword: PASSWORD });
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('PASSWORD_REUSED');

    const ok = await first.agent.post('/api/auth/change-password').send({ currentPassword: PASSWORD, newPassword: 'a brand new passphrase' });
    expect(ok.status).toBe(204);
    expect((await first.agent.get('/api/admin/users')).status).toBe(200);
    expect((await other.agent.get('/api/auth/me')).status).toBe(401);
    expect(audit.find({ action: 'AUTH_PASSWORD_CHANGED', entityId: u.id })).toHaveLength(1);
    expect((await loginViaApi(app, u.email, 'a brand new passphrase')).res.status).toBe(200);
  });
});

describe('password policy (BR-2, BR-13)', () => {
  it('enforces length, email and common-password rules', () => {
    expect(checkPasswordPolicy('short', 'a@b.c')).toBe('TOO_SHORT');
    expect(checkPasswordPolicy('x'.repeat(129))).toBe('TOO_LONG');
    expect(checkPasswordPolicy('long.user@example.test', 'Long.User@example.test')).toBe('SAME_AS_EMAIL');
    expect(checkPasswordPolicy('Password123')).toBe('TOO_COMMON');
    expect(checkPasswordPolicy('plain lowercase words')).toBeNull();
  });

  it('generates ≥ 16-character temporary passwords that pass the policy', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const p = generateTemporaryPassword();
      expect(p.replace(/-/g, '').length).toBeGreaterThanOrEqual(16);
      expect(checkPasswordPolicy(p)).toBeNull();
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });
});
