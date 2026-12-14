// Client module: candidates (M3) — HR candidate list, create/edit with consent, detail with booking.
import type { ClientModule } from '../../core/types';
import { CandidateCreatePage, CandidateEditPage } from './CandidateFormPage';
import { CandidateDetailPage } from './CandidateDetailPage';
import { CandidateListPage } from './CandidateListPage';
import './candidates.css';

export const module: ClientModule = {
  routes: [
    { path: '/candidates', element: <CandidateListPage />, permission: 'candidates.manage' },
    { path: '/candidates/new', element: <CandidateCreatePage />, permission: 'candidates.manage' },
    { path: '/candidates/:id', element: <CandidateDetailPage />, permission: 'candidates.manage' },
    { path: '/candidates/:id/edit', element: <CandidateEditPage />, permission: 'candidates.manage' },
  ],
  navItems: [
    { label: 'Candidates', path: '/candidates', roles: ['HR'], order: 10, icon: '👤' },
    { label: 'New candidate', path: '/candidates/new', roles: ['HR'], order: 11, icon: '➕' },
  ],
};
