// Open the configured database, make it current, apply pending migrations.
import { config } from './config';
import { openDatabase, setDb, type Database } from './db';
import { logger } from './logger';
import { runMigrations } from './migrations';

export function initDb(filePath: string = config.databasePath): Database {
  const database = openDatabase(filePath);
  setDb(database);
  const applied = runMigrations(database);
  if (applied.length) logger.info('migrations applied', { applied });
  return database;
}
