// Client module: security (M5 — security desk). Mobile-first screens for the gate guard.
import type { ClientModule } from '../../core/types';
import { DoneBadge, OnCampusBadge } from './components';
import { TodayPage } from './TodayPage';
import { VerifyPage } from './VerifyPage';
import { VisitsPage } from './VisitsPage';
import './security.css';

export const module: ClientModule = {
  routes: [
    { path: '/security', element: <TodayPage />, permission: 'security.search' },
    { path: '/security/verify/:candidateId', element: <VerifyPage />, permission: 'security.verify' },
    { path: '/security/on-campus', element: <VisitsPage view="on-campus" />, permission: 'campus.lists' },
    { path: '/security/done', element: <VisitsPage view="done-still-on-campus" />, permission: 'campus.lists' },
  ],
  navItems: [
    { label: 'Today', path: '/security', roles: ['SECURITY'], order: 0, icon: '🔍' },
    { label: 'On campus', path: '/security/on-campus', roles: ['SECURITY'], order: 1, icon: '🏢', Badge: OnCampusBadge },
    { label: 'Done', path: '/security/done', roles: ['SECURITY'], order: 2, icon: '✓', Badge: DoneBadge },
  ],
};
