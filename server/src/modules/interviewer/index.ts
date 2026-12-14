// Module: interviewer (M4) — see specs/04-interviewer-workflow.md. Routes: ./routes.ts; logic: ./service.ts.
import type { Router } from 'express';
import type { ServerModule } from '../../core/types';
import { registerRoutes } from './routes';

export const module: ServerModule = {
  name: 'interviewer',
  register(router: Router) {
    registerRoutes(router);
  },
};
