// Express app factory. Used by main.ts (real server) and by tests (createApp() + supertest).
import { existsSync } from 'node:fs';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express, { Router } from 'express';
import helmet from 'helmet';
import { csrfMiddleware, sessionMiddleware } from './core/auth';
import { config, PROJECT_ROOT } from './core/config';
import { apiNotFound, errorMiddleware } from './core/errors';
import { requestIdMiddleware } from './core/http';
import { coreRouter } from './core/routes';
import { modules } from './modules/registry';

export function createApp(): express.Express {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: config.env === 'production' ? undefined : false }));
  app.use(requestIdMiddleware);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use(cookieParser());

  const api = Router();
  api.use(sessionMiddleware);
  api.use(csrfMiddleware);
  api.use(coreRouter());
  for (const m of modules) m.register(api, { config });
  api.use(apiNotFound);
  app.use('/api', api);

  // Production: serve the built SPA (never the storage/ folder).
  const dist = path.join(PROJECT_ROOT, 'dist', 'client');
  if (config.env === 'production' && existsSync(dist)) {
    app.use(express.static(dist, { index: false }));
    app.get('/{*splat}', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }

  app.use(errorMiddleware);
  return app;
}
