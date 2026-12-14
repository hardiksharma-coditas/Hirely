// Migration runner. Applies server/db/migrations/NNNN_name.sql files in numeric order, each in
// its own transaction, recording them in `schema_migrations`. Forward-only (no down migrations):
// to undo, write a new migration. Number ranges per module: see specs/00-foundation.md §4.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './config';
import type { Database } from './db';
import { logger } from './logger';

export const MIGRATIONS_DIR = path.join(PROJECT_ROOT, 'server', 'db', 'migrations');

export interface MigrationFile {
  version: number;
  name: string;
  file: string;
}

export function listMigrations(dir = MIGRATIONS_DIR): MigrationFile[] {
  const files = readdirSync(dir).filter((f) => /^\d{4}_[\w-]+\.sql$/.test(f));
  const list = files.map((f) => ({ version: Number(f.slice(0, 4)), name: f.replace(/\.sql$/, ''), file: path.join(dir, f) }));
  list.sort((a, b) => a.version - b.version);
  const seen = new Map<number, string>();
  for (const m of list) {
    if (seen.has(m.version)) throw new Error(`Duplicate migration number ${m.version}: ${seen.get(m.version)} and ${m.name}`);
    seen.set(m.version, m.name);
  }
  return list;
}

/** Apply all pending migrations. Returns the names applied. Safe to run repeatedly. */
export function runMigrations(database: Database, dir = MIGRATIONS_DIR): string[] {
  database.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Set(database.all<{ version: number }>('SELECT version FROM schema_migrations').map((r) => r.version));
  const done: string[] = [];
  for (const m of listMigrations(dir)) {
    if (applied.has(m.version)) continue;
    const sql = readFileSync(m.file, 'utf8');
    try {
      database.transaction(() => {
        database.exec(sql);
        database.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)', [
          m.version,
          m.name,
          new Date().toISOString(),
        ]);
      });
    } catch (err) {
      throw new Error(`Migration ${m.name} failed: ${(err as Error).message}`);
    }
    logger.debug('migration applied', { name: m.name });
    done.push(m.name);
  }
  return done;
}
