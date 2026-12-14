// Typed SQLite helper over Node's built-in `node:sqlite` (DatabaseSync — synchronous, no native deps).
//
//   import { db } from '../../core';
//   const user = db.get<UserRow>('SELECT * FROM users WHERE id = ?', [id]);
//   const rows = db.all<SlotRow>('SELECT * FROM slots WHERE interviewer_id = :iid', { iid });
//   db.transaction(() => { db.run(...); audit.log(...); events.emit(...); });
//
// Params: positional array (`?`) or named object (`:name` / `$name` / `@name`, keys without prefix).
// Booleans become 0/1, Dates become ISO strings, undefined becomes NULL.
// Transactions are SYNCHRONOUS (DatabaseSync): never `await` inside db.transaction().
// Nested transaction() calls use SAVEPOINTs. db.afterCommit(fn) runs fn after the outermost commit.

import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType, StatementSync } from 'node:sqlite';
import { logger } from './logger';

// Loaded through createRequire so bundlers/test runners never try to resolve 'node:sqlite' themselves.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlParam = SqlValue | boolean | Date | undefined;
export type SqlParams = readonly SqlParam[] | Record<string, SqlParam>;

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

function norm(v: SqlParam): SqlValue {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  return v;
}

function normParams(params?: SqlParams): SqlValue[] | Record<string, SqlValue>[] {
  if (params === undefined) return [];
  if (Array.isArray(params)) return (params as SqlParam[]).map(norm);
  const out: Record<string, SqlValue> = {};
  for (const [k, v] of Object.entries(params)) out[k] = norm(v);
  return [out];
}

interface TxFrame {
  hooks: Array<() => void>;
  rollbackHooks: Array<() => void>;
}

export class Database {
  readonly raw: DatabaseSyncType;
  readonly path: string;
  private stmts = new Map<string, StatementSync>();
  private frames: TxFrame[] = [];
  private savepointSeq = 0;

  constructor(filePath: string) {
    this.path = filePath;
    if (filePath !== ':memory:') mkdirSync(path.dirname(filePath), { recursive: true });
    this.raw = new DatabaseSync(filePath);
    this.raw.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (filePath !== ':memory:') this.raw.exec('PRAGMA journal_mode = WAL;');
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  /** First row or undefined. */
  get<T = Record<string, unknown>>(sql: string, params?: SqlParams): T | undefined {
    return this.stmt(sql).get(...(normParams(params) as SqlValue[])) as T | undefined;
  }

  /** All rows. */
  all<T = Record<string, unknown>>(sql: string, params?: SqlParams): T[] {
    return this.stmt(sql).all(...(normParams(params) as SqlValue[])) as T[];
  }

  /** INSERT / UPDATE / DELETE. Check `.changes` for conditional updates (optimistic locking). */
  run(sql: string, params?: SqlParams): RunResult {
    return this.stmt(sql).run(...(normParams(params) as SqlValue[])) as RunResult;
  }

  /** Run raw SQL (several statements, no params). */
  exec(sql: string): void {
    this.raw.exec(sql);
  }

  get inTransaction(): boolean {
    return this.frames.length > 0;
  }

  /**
   * Run fn in a transaction (BEGIN IMMEDIATE), or a SAVEPOINT when already inside one.
   * Commits when fn returns, rolls back when it throws (and rethrows). fn must be synchronous.
   */
  transaction<T>(fn: () => T): T {
    const outer = this.frames.length === 0;
    const sp = `sp_${++this.savepointSeq}`;
    this.raw.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    const frame: TxFrame = { hooks: [], rollbackHooks: [] };
    this.frames.push(frame);
    let result: T;
    try {
      result = fn();
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw new Error('db.transaction() callback must be synchronous (node:sqlite is sync). Do not await inside it.');
      }
    } catch (err) {
      this.frames.pop();
      try {
        this.raw.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      } catch (rbErr) {
        logger.error('rollback failed', { error: String(rbErr) });
      }
      for (const hook of frame.rollbackHooks) {
        try {
          hook();
        } catch (hookErr) {
          logger.error('onRollback hook failed', { error: String(hookErr) });
        }
      }
      throw err;
    }
    this.frames.pop();
    if (outer) {
      this.raw.exec('COMMIT');
      for (const hook of frame.hooks) {
        try {
          hook();
        } catch (err) {
          logger.error('afterCommit hook failed', { error: String(err) });
        }
      }
    } else {
      this.raw.exec(`RELEASE ${sp}`);
      const parent = this.frames[this.frames.length - 1];
      parent.hooks.push(...frame.hooks);
      parent.rollbackHooks.push(...frame.rollbackHooks);
    }
    return result;
  }

  /** Run fn after the current outermost transaction commits (dropped on rollback). Outside a transaction: runs now. */
  afterCommit(fn: () => void): void {
    const top = this.frames[this.frames.length - 1];
    if (top) top.hooks.push(fn);
    else fn();
  }

  /** Run fn if the current transaction rolls back (compensating actions, e.g. delete a just-written file). Outside a transaction: no-op. */
  onRollback(fn: () => void): void {
    const top = this.frames[this.frames.length - 1];
    if (top) top.rollbackHooks.push(fn);
  }

  close(): void {
    this.stmts.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}

let current: Database | null = null;

export function openDatabase(filePath: string): Database {
  return new Database(filePath);
}

/** The process-wide connection. Throws if none has been set (call initDb() at startup, setupTestDb() in tests). */
export function getDb(): Database {
  if (!current) throw new Error('Database not initialised. Call initDb() (server) or setupTestDb() (tests).');
  return current;
}

export function setDb(database: Database | null): void {
  current = database;
}

export function closeDb(): void {
  current?.close();
  current = null;
}

/**
 * `db` always points at the current connection (so tests can swap it).
 * Use it everywhere: db.get / db.all / db.run / db.transaction / db.afterCommit.
 */
export const db = {
  get: <T = Record<string, unknown>>(sql: string, params?: SqlParams) => getDb().get<T>(sql, params),
  all: <T = Record<string, unknown>>(sql: string, params?: SqlParams) => getDb().all<T>(sql, params),
  run: (sql: string, params?: SqlParams) => getDb().run(sql, params),
  exec: (sql: string) => getDb().exec(sql),
  transaction: <T>(fn: () => T): T => getDb().transaction(fn),
  afterCommit: (fn: () => void) => getDb().afterCommit(fn),
  onRollback: (fn: () => void) => getDb().onRollback(fn),
  get inTransaction() {
    return getDb().inTransaction;
  },
};

// ───────── helpers ─────────

/** True if err is a SQLite constraint failure. `match` narrows it: an index/column name or a trigger message such as 'SLOT_OVERLAP'. */
export function isConstraintError(err: unknown, match?: string): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { errcode?: unknown }).errcode;
  // SQLITE_CONSTRAINT = 19; extended codes (UNIQUE 2067, CHECK 275, TRIGGER 1811, …) share the low byte.
  const isConstraint = (typeof code === 'number' && (code & 0xff) === 19) || /constraint failed/i.test(err.message);
  if (!isConstraint) return false;
  return match ? err.message.includes(match) : true;
}

/** Map a 0/1 column to boolean. */
export const toBool = (v: unknown): boolean => v === 1 || v === true || v === '1';

/** Parse a JSON TEXT column (null-safe). */
export function parseJson<T>(v: unknown, fallback: T): T {
  if (typeof v !== 'string' || v === '') return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

/** Build "a = :a, b = :b" for dynamic UPDATEs from a patch object (keys are trusted column names). */
export function setClause(patch: Record<string, unknown>): string {
  return Object.keys(patch)
    .map((k) => `${k} = :${k}`)
    .join(', ');
}
