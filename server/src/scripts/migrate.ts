// npm run migrate — apply pending migrations to the configured database.
import { config } from '../core/config';
import { closeDb, openDatabase } from '../core/db';
import { runMigrations } from '../core/migrations';

const database = openDatabase(config.databasePath);
const applied = runMigrations(database);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
database.close();
closeDb();
