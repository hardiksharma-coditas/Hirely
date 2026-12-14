// Central role → permission matrix (spec 01 §7.2 plus keys other specs need).
// The server enforces it with requirePermission(key); the client uses it only to hide UI.
// "Own"/"Today" scoping (e.g. an interviewer may only see their own slots) is NOT expressed
// here: the module checks scope itself and returns 404 for records outside it.
//
// Rules for module agents: you may APPEND a new key (and its roles) if your spec needs one.
// Never remove or rename a key, and never grant ADMIN access to candidate data (spec 01 A-3).

import type { Role } from './enums';

export const PERMISSIONS = {
  // M1 — auth & users
  'auth.self': ['ADMIN', 'HR', 'INTERVIEWER', 'SECURITY'],
  'users.manage': ['ADMIN'],
  'settings.manage': ['ADMIN'],
  'users.lookup.interviewers': ['HR', 'INTERVIEWER'],

  // M2 — slots (INTERVIEWER: own only; HR: any interviewer)
  'slots.read': ['HR', 'INTERVIEWER'],
  'slots.manage': ['HR', 'INTERVIEWER'],
  /** HR-only extras: manage slots of any interviewer, cascade-cancel a BOOKED slot. */
  'slots.manage.any': ['HR'],

  // M3 — candidates & scheduling
  'candidates.manage': ['HR'],
  'candidates.read.assigned': ['INTERVIEWER'],
  'rounds.schedule': ['HR'],

  // M4 — interviewer workflow
  'rounds.complete': ['INTERVIEWER'],

  // M0 file service (registered files and gate captures)
  'files.candidate.photo': ['HR', 'INTERVIEWER', 'SECURITY'],
  'files.candidate.id': ['HR', 'SECURITY'],
  'files.verification': ['HR', 'SECURITY'],
  'files.upload.registered': ['HR'],
  'files.upload.gate': ['SECURITY'],

  // M5 — security desk
  'security.search': ['SECURITY'],
  'security.verify': ['SECURITY'],
  'campus.lists': ['SECURITY'],
  'campus.checkout': ['SECURITY'],

  // M6 — alerts & jobs
  'alerts.security': ['SECURITY'],
  'alerts.read.all': ['ADMIN'],
  'jobs.run': ['ADMIN'],

  // M7 — dashboards & audit
  'dashboard.hr': ['HR'],
  'dashboard.admin': ['ADMIN'],
  'audit.read': ['ADMIN', 'HR'], // OQ-7: HR read-only
  'audit.export': ['ADMIN'],

  // Dev-only tooling (clock shift for V3). Endpoints are disabled in production anyway.
  'dev.tools': ['ADMIN'],
} as const satisfies Record<string, readonly Role[]>;

export type PermissionKey = keyof typeof PERMISSIONS;

export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as PermissionKey[];

export function hasPermission(role: Role | null | undefined, key: PermissionKey): boolean {
  if (!role) return false;
  return (PERMISSIONS[key] as readonly Role[]).includes(role);
}

export function permissionsForRole(role: Role): PermissionKey[] {
  return PERMISSION_KEYS.filter((k) => hasPermission(role, k));
}
