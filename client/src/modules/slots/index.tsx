// Client module: slots (M2) — "My availability" (INTERVIEWER) and "All slots" (HR) at /availability.
import type { ClientModule } from '../../core/types';
import { AvailabilityPage } from './AvailabilityPage';

export const module: ClientModule = {
  routes: [{ path: '/availability', element: <AvailabilityPage />, permission: 'slots.read' }],
  navItems: [
    { label: 'My availability', path: '/availability', roles: ['INTERVIEWER'], order: 20, icon: '🗓' },
    { label: 'All slots', path: '/availability', roles: ['HR'], order: 30, icon: '🗓' },
  ],
};
