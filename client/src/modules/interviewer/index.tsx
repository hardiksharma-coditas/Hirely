// Client module: interviewer (M4). Landing page /interviewer (LANDING_PATHS.INTERVIEWER).
import type { ClientModule } from '../../core/types';
import { CandidateDetailPage } from './CandidateDetailPage';
import { MyRoundsPage } from './MyRoundsPage';

export const module: ClientModule = {
  routes: [
    { path: '/interviewer', element: <MyRoundsPage />, permission: 'rounds.complete' },
    { path: '/interviewer/candidates/:id', element: <CandidateDetailPage />, permission: 'candidates.read.assigned' },
  ],
  navItems: [{ label: 'My rounds', path: '/interviewer', roles: ['INTERVIEWER'], order: 0, icon: '≡' }],
};
