// Contract for client modules: client/src/modules/<name>/index.tsx exports `routes` and `navItems`.
import type { ComponentType, ReactNode } from 'react';
import type { Role } from '../../../shared/enums';
import type { PermissionKey } from '../../../shared/permissions';

export interface ModuleRoute {
  /** Absolute path, e.g. '/availability' or '/candidates/:id'. */
  path: string;
  element: ReactNode;
  /** Required permission (any of). Omit for "any logged-in user". Ignored when public. */
  permission?: PermissionKey | PermissionKey[];
  /** Public route (e.g. /login): no auth required. */
  public?: boolean;
  /** 'app' (default) renders inside the shell with nav; 'none' renders bare (login page). */
  layout?: 'app' | 'none';
}

export interface NavItem {
  label: string;
  path: string;
  /** Roles that see this item. */
  roles: Role[];
  /** Sort key within the nav (lower first). Landing page items use 0–9. */
  order?: number;
  /** Short emoji/text glyph shown in compact (mobile) navigation. */
  icon?: string;
  /** Optional live badge (e.g. overstay count). Rendered next to the label. */
  Badge?: ComponentType;
}

export interface ClientModule {
  routes: ModuleRoute[];
  navItems: NavItem[];
}
