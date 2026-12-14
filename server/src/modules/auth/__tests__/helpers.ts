import request from 'supertest';
import { config, hashPassword, type Role } from '../../../core';
import { createTestApp, createTestUser } from '../../../core/testing';

export const PASSWORD = 'correct horse battery staple';
let cachedHash: string | null = null;

export async function userWithPassword(role: Role, overrides: { email?: string; mustChangePassword?: boolean; active?: boolean; name?: string } = {}) {
  cachedHash ??= await hashPassword(PASSWORD);
  return createTestUser(role, { passwordHash: cachedHash, ...overrides });
}

/** Log in through POST /api/auth/login; returns an agent carrying the cookie + CSRF header. */
export async function loginViaApi(app: ReturnType<typeof createTestApp>, email: string, password = PASSWORD) {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const sid = setCookie.find((c) => c.startsWith(`${config.session.cookieName}=`));
  const cookie = sid ? sid.split(';')[0] : '';
  const agent = request.agent(app);
  if (cookie) agent.set('Cookie', cookie);
  if (res.body?.csrfToken) agent.set('X-CSRF-Token', res.body.csrfToken);
  return { res, agent, cookie, setCookie };
}
