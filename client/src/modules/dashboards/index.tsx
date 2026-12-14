// Client module: dashboards (M7) — HR dashboard (/hr), gate rejections list, Admin dashboard (/admin), audit log viewer.
import type { ClientModule } from '../../core/types';
import { AdminDashboard } from './AdminDashboard';
import { AuditLogPage } from './AuditLogPage';
import { GateRejectionsPage } from './GateRejections';
import { HrDashboard } from './HrDashboard';
import './dashboards.css';

export const module: ClientModule = {
  routes: [
    { path: '/hr', element: <HrDashboard />, permission: 'dashboard.hr' },
    { path: '/hr/gate-rejections', element: <GateRejectionsPage />, permission: 'dashboard.hr' },
    // HR read-only audit access (OQ-7). 'dashboard.hr' stands in until shared/permissions grants HR 'audit.read'.
    { path: '/hr/audit', element: <AuditLogPage />, permission: ['audit.read', 'dashboard.hr'] },
    { path: '/admin', element: <AdminDashboard />, permission: 'dashboard.admin' },
    { path: '/admin/audit', element: <AuditLogPage />, permission: 'audit.read' },
  ],
  navItems: [
    { label: 'Dashboard', path: '/hr', roles: ['HR'], order: 0, icon: '▦' },
    { label: 'Gate rejections', path: '/hr/gate-rejections', roles: ['HR'], order: 60, icon: '⛔' },
    { label: 'Audit log', path: '/hr/audit', roles: ['HR'], order: 90, icon: '☰' },
    { label: 'Dashboard', path: '/admin', roles: ['ADMIN'], order: 0, icon: '▦' },
    { label: 'Audit log', path: '/admin/audit', roles: ['ADMIN'], order: 90, icon: '☰' },
  ],
};
