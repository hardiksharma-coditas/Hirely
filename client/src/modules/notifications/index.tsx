// Client module: notifications (M6) — security overstay alerts (+ nav badge), admin job runs, HR dev email outbox.
// Other modules (M5 security desk) may import OverstayAlertBanner / OverstayBadge / useAlertCount from here.
import type { ClientModule } from '../../core/types';
import { OverstayBadge } from './components';
import { EmailOutboxPage, JobsPage, SecurityAlertsPage } from './pages';

export const module: ClientModule = {
  routes: [
    { path: '/security/alerts', element: <SecurityAlertsPage />, permission: 'alerts.security' },
    { path: '/admin/jobs', element: <JobsPage />, permission: 'jobs.run' },
    { path: '/notifications/outbox', element: <EmailOutboxPage />, permission: 'candidates.manage' },
  ],
  navItems: [
    { label: 'Alerts', path: '/security/alerts', roles: ['SECURITY'], order: 20, icon: '🔔', Badge: OverstayBadge },
    { label: 'Background jobs', path: '/admin/jobs', roles: ['ADMIN'], order: 80, icon: '⚙' },
    { label: 'Email outbox', path: '/notifications/outbox', roles: ['HR'], order: 90, icon: '✉' },
  ],
};

export { OverstayAlertBanner, OverstayBadge, AlertCard } from './components';
export { useAlertCount, useAlerts, notifyAlertsChanged, ALERTS_CHANGED_EVENT } from './hooks';
export { alertsApi, type AlertDto } from './api';
