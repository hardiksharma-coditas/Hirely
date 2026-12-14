// Server entry point: npm run dev:api / npm start.
import { createApp } from './app';
import { config } from './core/config';
import { closeDb } from './core/db';
import { initDb } from './core/bootstrap';
import { logger } from './core/logger';
import { modules } from './modules/registry';

async function main() {
  initDb();
  const app = createApp();
  const stops: Array<() => void> = [];
  for (const m of modules) {
    const stop = await m.start?.({ config });
    if (typeof stop === 'function') stops.push(stop);
  }
  const server = app.listen(config.port, () => logger.info(`API listening on http://localhost:${config.port} (${config.env})`));
  const shutdown = () => {
    stops.forEach((s) => s());
    server.close(() => {
      closeDb();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.error('startup failed', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
