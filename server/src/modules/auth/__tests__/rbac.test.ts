// T1.5 — every role is blocked from the other roles' APIs (spec 01 §7, AC 14).
//
// Part 1 checks M1's own endpoints against the expected key, including the 2xx path for allowed roles.
// Part 2 discovers EVERY route mounted under /api (all modules) and checks, per route:
//   - anonymous → 401 (unless the route is on the small public allow-list);
//   - a role lacking the route's key → 403 FORBIDDEN, and details.required lists keys the role does not
//     hold in shared/permissions.ts; a role holding one of those keys is never 403 FORBIDDEN;
//   - a route that no role is refused must be on the "any logged-in user" allow-list — otherwise it
//     has no permission key and the test fails (spec: "fails if a new endpoint has no permission key");
//   - a user who must change their password gets 403 PASSWORD_CHANGE_REQUIRED (BR-3).
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { describe, expect, it } from 'vitest';
import { hasPermission, PERMISSIONS, ROLES, type PermissionKey, type Role } from '../../../core';
import { anonymous, createTestApp, createTestUser, loginAs, setupTestDb } from '../../../core/testing';

setupTestDb();

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

// ───────── Part 1: M1 endpoints ─────────

interface M1Case {
  method: Method;
  path: (targetId: string) => string;
  key: PermissionKey;
  body?: unknown;
  /** Expected status for a role holding the key (a fresh target user is created for each call). */
  ok: number;
}

const M1_CASES: M1Case[] = [
  { method: 'get', path: () => '/api/admin/users', key: 'users.manage', ok: 200 },
  { method: 'post', path: () => `/api/admin/users`, key: 'users.manage', body: () => ({ name: 'X', email: `${randomUUID()}@example.test`, role: 'HR' }), ok: 201 },
  { method: 'get', path: (id) => `/api/admin/users/${id}`, key: 'users.manage', ok: 200 },
  { method: 'patch', path: (id) => `/api/admin/users/${id}`, key: 'users.manage', body: { name: 'Renamed' }, ok: 200 },
  { method: 'get', path: (id) => `/api/admin/users/${id}/future-rounds`, key: 'users.manage', ok: 200 },
  { method: 'post', path: (id) => `/api/admin/users/${id}/deactivate`, key: 'users.manage', body: {}, ok: 200 },
  { method: 'post', path: (id) => `/api/admin/users/${id}/reset-password`, key: 'users.manage', body: {}, ok: 200 },
  { method: 'post', path: (id) => `/api/admin/users/${id}/unlock`, key: 'users.manage', ok: 204 },
  { method: 'get', path: () => '/api/admin/settings', key: 'settings.manage', ok: 200 },
  {
    method: 'put',
    path: () => '/api/admin/settings',
    key: 'settings.manage',
    body: { overstayThresholdMinutes: 20, retentionDays: 10, emailSenderAddress: 'a@example.com', emailSenderName: 'N' },
    ok: 200,
  },
  { method: 'get', path: () => '/api/users/interviewers', key: 'users.lookup.interviewers', ok: 200 },
];

function send(agent: ReturnType<typeof anonymous> | Awaited<ReturnType<typeof loginAs>>['agent'], method: Method, path: string, body?: unknown) {
  const req = agent[method](path);
  return body === undefined ? req : req.send(body as object);
}

describe('RBAC: M1 endpoints × roles', () => {
  for (const c of M1_CASES) {
    const label = `${c.method.toUpperCase()} ${c.path(':id')}`;
    it(`${label} → anonymous 401, roles without ${c.key} 403, roles with it ${c.ok}`, async () => {
      const app = createTestApp();
      const body = typeof c.body === 'function' ? (c.body as () => unknown)() : c.body;
      expect((await send(anonymous(app), c.method, c.path(randomUUID()), body)).status).toBe(401);
      for (const role of ROLES) {
        const target = createTestUser('SECURITY');
        const { agent } = await loginAs(role, { app });
        const b = typeof c.body === 'function' ? (c.body as () => unknown)() : c.body;
        const res = await send(agent, c.method, c.path(target.id), b);
        if (hasPermission(role, c.key)) {
          expect(res.status, `${role} ${label}: ${JSON.stringify(res.body)}`).toBe(c.ok);
        } else {
          expect(res.status, `${role} ${label}`).toBe(403);
          expect(res.body.error.code).toBe('FORBIDDEN');
        }
      }
    });
  }

  it('self-service auth endpoints are open to every role', async () => {
    const app = createTestApp();
    for (const role of ROLES) {
      const { agent } = await loginAs(role, { app });
      expect((await agent.get('/api/auth/me')).status).toBe(200);
      // Wrong current password → 401 INVALID_CREDENTIALS (passes the guard; not FORBIDDEN).
      const cp = await agent.post('/api/auth/change-password').send({ currentPassword: 'x', newPassword: 'something long enough' });
      expect(cp.body.error.code).toBe('INVALID_CREDENTIALS');
      expect((await agent.post('/api/auth/logout')).status).toBe(204);
    }
  });
});

// ───────── Part 2: every mounted API route ─────────

interface DiscoveredRoute {
  method: Method;
  path: string;
}

interface LayerLike {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle?: { stack?: LayerLike[] };
  rawPath?: unknown;
}

function discoverRoutes(app: Express): DiscoveredRoute[] {
  const out: DiscoveredRoute[] = [];
  const walk = (stack: LayerLike[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          for (const [m, on] of Object.entries(layer.route.methods)) {
            if (on && ['get', 'post', 'put', 'patch', 'delete'].includes(m)) out.push({ method: m as Method, path: prefix + p });
          }
        }
      } else if (layer.handle?.stack) {
        const raw = typeof layer.rawPath === 'string' ? layer.rawPath : '';
        walk(layer.handle.stack, prefix + (raw === '/' ? '' : raw));
      }
    }
  };
  const root = (app as unknown as { router: { stack: LayerLike[] } }).router;
  walk(root.stack, '');
  const seen = new Set<string>();
  return out
    .filter((r) => r.path.startsWith('/api/'))
    .filter((r) => {
      const k = `${r.method} ${r.path}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

/** Fill path params with a random uuid; strip optional/wildcard syntax. */
function concrete(path: string): string {
  return path
    .replace(/\{([^}]*)\}/g, '$1')
    .replace(/\*\w+/g, 'x')
    .replace(/:(\w+)/g, () => randomUUID());
}

const key = (r: DiscoveredRoute) => `${r.method.toUpperCase()} ${r.path}`;

/** No session needed (the signed file token is its own credential). */
const PUBLIC_ROUTES = new Set(['GET /api/health', 'POST /api/auth/login', 'GET /api/auth/password-policy', 'GET /api/files/:token']);

/** Any logged-in user; record-level scoping happens inside (spec 01 §7.2 auth.self, M0 file policy). */
const ANY_USER_ROUTES = new Set(['GET /api/auth/me', 'POST /api/auth/logout', 'POST /api/auth/change-password', 'GET /api/files/:id/link']);

/** Allowed while must_change_password is set (BR-3). */
const PASSWORD_CHANGE_ROUTES = new Set(['GET /api/auth/me', 'POST /api/auth/logout', 'POST /api/auth/change-password']);

/** Expected key(s) for M1 routes — cross-checked against what the guard reports. */
const M1_EXPECTED: Record<string, PermissionKey[]> = {
  'GET /api/admin/users': ['users.manage'],
  'POST /api/admin/users': ['users.manage'],
  'GET /api/admin/users/:id': ['users.manage'],
  'PATCH /api/admin/users/:id': ['users.manage'],
  'GET /api/admin/users/:id/future-rounds': ['users.manage'],
  'POST /api/admin/users/:id/deactivate': ['users.manage'],
  'POST /api/admin/users/:id/reactivate': ['users.manage'],
  'POST /api/admin/users/:id/reset-password': ['users.manage'],
  'POST /api/admin/users/:id/unlock': ['users.manage'],
  'GET /api/admin/settings': ['settings.manage'],
  'PUT /api/admin/settings': ['settings.manage'],
  'GET /api/users/interviewers': ['users.lookup.interviewers'],
};

const TIMEOUT_MS = 4000;

async function call(agent: ReturnType<typeof anonymous> | Awaited<ReturnType<typeof loginAs>>['agent'], r: DiscoveredRoute) {
  const req = agent[r.method](concrete(r.path)).timeout({ response: TIMEOUT_MS });
  try {
    return await (r.method === 'get' || r.method === 'delete' ? req : req.send({}));
  } catch (err) {
    // Streaming endpoints (SSE) never finish: they passed the guards.
    if ((err as { timeout?: number }).timeout) return { status: 200, body: {} as Record<string, unknown>, timedOut: true };
    throw err;
  }
}

describe('RBAC: every /api route × every role (T1.5)', () => {
  it('discovers the M1 routes (sanity check of the route walker)', () => {
    const routes = discoverRoutes(createTestApp()).map(key);
    for (const k of Object.keys(M1_EXPECTED)) expect(routes).toContain(k);
    expect(routes).toContain('GET /api/auth/me');
  });

  it('anonymous → 401; roles without the key → 403; the key matches shared/permissions.ts', async () => {
    const app = createTestApp();
    const routes = discoverRoutes(app);
    const users: Record<Role, ReturnType<typeof createTestUser>> = {
      ADMIN: createTestUser('ADMIN'),
      HR: createTestUser('HR'),
      INTERVIEWER: createTestUser('INTERVIEWER'),
      SECURITY: createTestUser('SECURITY'),
    };
    const problems: string[] = [];

    for (const r of routes) {
      const k = key(r);
      if (!PUBLIC_ROUTES.has(k)) {
        const res = await call(anonymous(app), r);
        if (res.status !== 401) problems.push(`${k}: anonymous got ${res.status} (expected 401)`);
      }
      if (PUBLIC_ROUTES.has(k)) continue;

      const forbiddenFor: Role[] = [];
      const required = new Set<PermissionKey>();
      const statusByRole: Partial<Record<Role, number>> = {};
      for (const role of ROLES) {
        // Fresh session per call: a route may revoke the caller's session (e.g. logout).
        const { agent } = await loginAs(users[role], { app });
        const res = await call(agent, r);
        statusByRole[role] = res.status;
        if (res.status === 401) problems.push(`${k}: ${role} got 401 with a valid session`);
        // A role-level denial is a 403 carrying details.required (requirePermission). Modules may rename
        // the code (e.g. M4's FORBIDDEN_ROLE) but must keep details.required.
        const required403 = res.status === 403 && Array.isArray(res.body?.error?.details?.required);
        if (res.status === 403 && res.body?.error?.code === 'FORBIDDEN' && !required403) {
          problems.push(`${k}: 403 FORBIDDEN for ${role} without details.required`);
        }
        if (required403) {
          forbiddenFor.push(role);
          const req = res.body.error.details.required as PermissionKey[];
          for (const key of req) {
            if (!(key in PERMISSIONS)) problems.push(`${k}: unknown permission key "${key}"`);
            else if (hasPermission(role, key)) problems.push(`${k}: ${role} holds "${key}" but was refused`);
            required.add(key);
          }
        }
      }
      // Roles that hold a required key must pass the role guard.
      for (const role of ROLES) {
        const holds = [...required].some((key) => hasPermission(role, key));
        if (holds && forbiddenFor.includes(role)) problems.push(`${k}: ${role} holds the key but got 403`);
        if (required.size > 0 && !holds && !forbiddenFor.includes(role)) {
          problems.push(`${k}: ${role} lacks ${[...required].join('|')} but got ${statusByRole[role]}`);
        }
      }
      if (forbiddenFor.length === 0 && !ANY_USER_ROUTES.has(k)) {
        problems.push(`${k}: no role is refused — endpoint has no permission key (statuses ${JSON.stringify(statusByRole)})`);
      }
      const expected = M1_EXPECTED[k];
      if (expected && [...required].sort().join() !== [...expected].sort().join()) {
        problems.push(`${k}: guarded by ${[...required].join('|')}, expected ${expected.join('|')}`);
      }
    }
    expect(problems).toEqual([]);
  }, 180_000);

  it('a user who must change their password is held at 403 PASSWORD_CHANGE_REQUIRED everywhere else (BR-3)', async () => {
    const app = createTestApp();
    const problems: string[] = [];
    for (const role of ROLES) {
      const u = createTestUser(role, { mustChangePassword: true });
      for (const r of discoverRoutes(app)) {
        const k = key(r);
        if (PUBLIC_ROUTES.has(k) || PASSWORD_CHANGE_ROUTES.has(k)) continue;
        const { agent } = await loginAs(u, { app });
        const res = await call(agent, r);
        if (res.status !== 403 || res.body?.error?.code !== 'PASSWORD_CHANGE_REQUIRED') {
          problems.push(`${role} ${k}: got ${res.status} ${res.body?.error?.code ?? ''}`);
        }
      }
    }
    expect(problems).toEqual([]);
  }, 180_000);
});
