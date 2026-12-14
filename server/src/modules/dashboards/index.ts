// Module: dashboards (M7) — HR dashboard, Admin dashboard, audit log viewer API. See specs/07-dashboards-and-audit.md.
//   HR    : GET /dashboard/hr/today | candidate-states | candidates | gate-rejections | gate-rejections/:id/files
//   ADMIN : GET /dashboard/admin/summary
//   AUDIT : GET /audit-logs | /audit-logs/filters | /audit-logs/export.csv | /audit-logs/:id
import type { Router } from 'express';
import type { ServerModule } from '../../core/types';
import { registerAdminRoutes } from './admin';
import { registerAuditRoutes } from './auditLog';
import { registerHrRoutes } from './hr';

export const module: ServerModule = {
  name: 'dashboards',
  register(router: Router) {
    registerHrRoutes(router);
    registerAdminRoutes(router);
    registerAuditRoutes(router);
  },
};
