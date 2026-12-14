// Configuration & secrets (T0.2). Values come from environment variables, optionally loaded
// from the project-root `.env` (gitignored; template: `.env.example`; generate with `npm run setup:env`).
// Outside tests the app fails fast when a required secret is missing (spec 00 A17).

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const isTestRun = process.env.VITEST === 'true' || process.env.APP_ENV === 'test' || process.env.NODE_ENV === 'test';
const envFile = path.join(PROJECT_ROOT, '.env');
if (!isTestRun && existsSync(envFile)) process.loadEnvFile(envFile);

export type AppEnv = 'development' | 'test' | 'production';

export interface AppConfig {
  env: AppEnv;
  port: number;
  /** SQLite file path, or ':memory:'. */
  databasePath: string;
  /** Root directory of encrypted private file storage (never served statically). */
  storageDir: string;
  appBaseUrl: string;
  keys: {
    /** 32-byte key, AES-256-GCM for stored files. */
    fileEncryption: Buffer;
    /** 32-byte key, AES-256-GCM for PII columns (*_enc). */
    piiEncryption: Buffer;
    /** HMAC key for blind indexes (*_hash). */
    blindIndex: Buffer;
    /** HMAC key for signed file URLs and CSRF tokens. */
    urlSigning: Buffer;
    /** Key version prefix written with every ciphertext (rotation support). */
    version: string;
  };
  session: {
    cookieName: string;
    idleMinutes: number;
    absoluteHours: number;
    cookieSecure: boolean;
  };
  email: {
    transport: 'log' | 'smtp' | 'memory';
    smtpUrl: string | null;
    defaultFrom: string | null;
  };
  enableDevEndpoints: boolean;
  seedPassword: string | null;
}

// Fixed, obviously-fake keys used ONLY when running the test suite.
const TEST_KEY = (seed: string) => Buffer.alloc(32, seed);

function readKey(name: string, env: AppEnv): Buffer {
  const raw = process.env[name];
  if (!raw) {
    if (env === 'test') return TEST_KEY(name);
    throw new Error(
      `Missing required secret ${name}. Run "npm run setup:env" to generate a local .env (see .env.example).`,
    );
  }
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error(`${name} must be 32 bytes (64 hex chars or base64).`);
  return buf;
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export function loadConfig(): AppConfig {
  const env: AppEnv = isTestRun ? 'test' : ((process.env.APP_ENV as AppEnv) ?? 'development');
  const resolve = (p: string) => (p === ':memory:' || path.isAbsolute(p) ? p : path.join(PROJECT_ROOT, p));
  return {
    env,
    port: Number(process.env.PORT ?? 3001),
    databasePath: env === 'test' ? ':memory:' : resolve(process.env.DATABASE_PATH ?? 'data/app.db'),
    storageDir: resolve(process.env.STORAGE_DIR ?? 'storage'),
    appBaseUrl: process.env.APP_BASE_URL ?? 'http://localhost:5173',
    keys: {
      fileEncryption: readKey('FILE_ENCRYPTION_KEY', env),
      piiEncryption: readKey('PII_ENCRYPTION_KEY', env),
      blindIndex: readKey('BLIND_INDEX_KEY', env),
      urlSigning: readKey('URL_SIGNING_SECRET', env),
      version: process.env.ENCRYPTION_KEY_VERSION ?? 'v1',
    },
    session: {
      cookieName: 'sid',
      idleMinutes: Number(process.env.SESSION_IDLE_MINUTES ?? 60),
      absoluteHours: Number(process.env.SESSION_ABSOLUTE_HOURS ?? 12),
      cookieSecure: bool(process.env.COOKIE_SECURE, env === 'production'),
    },
    email: {
      transport: env === 'test' ? 'memory' : ((process.env.EMAIL_TRANSPORT as 'log' | 'smtp') ?? 'log'),
      smtpUrl: process.env.SMTP_URL || null,
      defaultFrom: process.env.EMAIL_FROM || null,
    },
    enableDevEndpoints: env !== 'production' && bool(process.env.ENABLE_DEV_ENDPOINTS, true),
    seedPassword: process.env.SEED_PASSWORD || null,
  };
}

/** The process-wide config. Tests may mutate fields (e.g. storageDir) via setupTestDb(). */
export const config: AppConfig = loadConfig();
