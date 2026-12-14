// Deep links into other modules' screens — only when that screen is registered and the viewer may open it
// (spec 07 §6.2: "otherwise it is plain text").
import { matchPath } from 'react-router-dom';
import type { PermissionKey } from '../../../../shared/permissions';
import type { ModuleRoute } from '../../core/types';
import { clientModules } from '../registry';

function routes(): ModuleRoute[] {
  // Read lazily: registry.ts imports this module, so it is not initialised at import time.
  return clientModules.flatMap((m) => m.routes);
}

/** The path if a registered route matches it and `can` allows that route; otherwise null. */
export function linkIfAllowed(path: string, can: (k: PermissionKey | PermissionKey[]) => boolean): string | null {
  const pathname = path.split('?')[0];
  const route = routes().find((r) => !r.public && matchPath({ path: r.path, end: true }, pathname));
  if (!route) return null;
  if (route.permission && !can(route.permission)) return null;
  return path;
}

/** Detail screen of an audit entity, by convention of the owning modules. */
export function entityPath(type: string, id: string | null): string | null {
  if (!id) return null;
  switch (type) {
    case 'Candidate':
      return `/candidates/${id}`;
    case 'User':
      return `/admin/users/${id}`;
    case 'Settings':
      return '/admin/settings';
    case 'Slot':
      return `/availability?view=list`;
    default:
      return null;
  }
}
