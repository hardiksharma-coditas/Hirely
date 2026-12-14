// Contract for server modules. Each module folder exports `module: ServerModule` from index.ts.
import type { Router } from 'express';
import type { AppConfig } from './config';

export interface ModuleContext {
  config: AppConfig;
}

export interface ServerModule {
  /** Folder name, e.g. 'slots'. */
  name: string;
  /**
   * Mount routes on the shared /api router (paths are relative to /api, e.g. router.get('/slots', ...)),
   * and subscribe to events (events.on). Called once per app instance — also in tests.
   */
  register(router: Router, ctx: ModuleContext): void;
  /** Long-running work (job schedulers). Called by main.ts only — NOT in tests. Return a stop function. */
  start?(ctx: ModuleContext): void | (() => void) | Promise<void | (() => void)>;
}
