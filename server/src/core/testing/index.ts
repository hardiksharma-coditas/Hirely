// Test helpers. Typical test file:
//
//   import { beforeEach, describe, expect, it } from 'vitest';
//   import { setupTestDb, loginAs, createTestApp, fixtures } from '../../core/testing';
//   setupTestDb();                                   // fresh in-memory DB + temp storage before EACH test
//   it('lists slots', async () => {
//     const { agent, user } = await loginAs('INTERVIEWER');
//     const res = await agent.get('/api/slots');     // cookie + X-CSRF-Token already set
//     expect(res.status).toBe(200);
//   });

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, afterEach, beforeEach } from 'vitest';
import type { Role } from '../../../../shared/enums';
import { createApp } from '../../app';
import { createSession } from '../auth';
import { clock } from '../clock';
import { config } from '../config';
import { closeDb, openDatabase, setDb, type Database } from '../db';
import { events } from '../events';
import { createUser, type UserRow } from '../fixtures';
import { runMigrations } from '../migrations';
import { storage } from '../storage';

export { fixtures } from '../fixtures';

let tempRoot: string | null = null;

/** Open a fresh in-memory DB with all migrations applied and make it current. */
export function freshDb(): Database {
  closeDb();
  const database = openDatabase(':memory:');
  setDb(database);
  runMigrations(database);
  return database;
}

/**
 * Register beforeEach/afterEach hooks: fresh in-memory DB, temp storage dir, real clock reset,
 * event handlers cleared (modules re-register theirs when createTestApp() is called).
 */
export function setupTestDb(opts: { keepHandlers?: boolean } = {}): void {
  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'ics-test-'));
    config.storageDir = tempRoot;
    storage.resetBackend();
    clock.reset();
    if (!opts.keepHandlers) events.clearHandlers();
    cachedApp = null;
    freshDb();
  });
  afterEach(async () => {
    await events.flush();
    clock.reset();
  });
  afterAll(() => {
    closeDb();
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });
}

let cachedApp: ReturnType<typeof createApp> | null = null;

/** The Express app with every module registered (fresh each call: modules re-subscribe to events). */
export function createTestApp(): ReturnType<typeof createApp> {
  cachedApp = createApp();
  return cachedApp;
}

/** Create a user (active, no forced password change) for a role. */
export function createTestUser(role: Role, overrides: Partial<Parameters<typeof createUser>[0]> = {}): UserRow {
  return createUser({ role, ...overrides });
}

export interface LoggedIn {
  agent: ReturnType<typeof request.agent>;
  user: UserRow;
  csrfToken: string;
  cookie: string;
  app: ReturnType<typeof createApp>;
}

/**
 * An authenticated supertest agent (session created directly, no M1 login endpoint needed).
 * Pass a role (a new user is created) or an existing user row. Every request carries the session
 * cookie and the X-CSRF-Token header.
 */
export async function loginAs(roleOrUser: Role | UserRow, opts: { app?: ReturnType<typeof createApp> } = {}): Promise<LoggedIn> {
  const user = typeof roleOrUser === 'string' ? createTestUser(roleOrUser) : roleOrUser;
  const app = opts.app ?? cachedApp ?? createTestApp();
  const s = createSession(user.id, { ip: '127.0.0.1', userAgent: 'vitest' });
  const cookie = `${config.session.cookieName}=${s.token}`;
  const agent = request.agent(app);
  agent.set('Cookie', cookie);
  agent.set('X-CSRF-Token', s.csrfToken);
  return { agent, user, csrfToken: s.csrfToken, cookie, app };
}

/** Unauthenticated supertest agent. */
export function anonymous(app = cachedApp ?? createTestApp()) {
  return request(app);
}
