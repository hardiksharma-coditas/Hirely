// Creates .env from .env.example with freshly generated keys (no-op if .env already exists).
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const target = path.join(root, '.env');
if (existsSync(target)) {
  console.log('.env already exists — leaving it unchanged.');
} else {
  let text = readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const k of ['FILE_ENCRYPTION_KEY', 'PII_ENCRYPTION_KEY', 'BLIND_INDEX_KEY', 'URL_SIGNING_SECRET']) {
    text = text.replace(new RegExp(`^${k}=.*$`, 'm'), `${k}=${randomBytes(32).toString('hex')}`);
  }
  writeFileSync(target, text);
  console.log('Created .env with random keys.');
}
