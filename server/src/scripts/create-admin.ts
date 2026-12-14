// Bootstrap the first ADMIN account (works in production, unlike the seed script).
//   npx tsx server/src/scripts/create-admin.ts --email admin@example.com --name "Site Admin"
// Prints a one-time temporary password; the admin must change it at first login.
// Refuses if an active ADMIN already exists (use the Users screen to add more).
import { audit } from '../core/audit';
import { hashPassword } from '../core/auth';
import { initDb } from '../core/bootstrap';
import { closeDb, db } from '../core/db';
import { createUser } from '../core/fixtures';
import { generateTemporaryPassword } from '../modules/auth/passwordPolicy';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const email = arg('email')?.trim().toLowerCase();
const name = arg('name')?.trim() || 'Administrator';
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Usage: create-admin --email <address> [--name "<full name>"]');
  process.exit(1);
}

initDb();
try {
  const admins = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'ADMIN' AND active = 1")!.n;
  if (admins > 0) {
    console.error(`An active ADMIN already exists (${admins}). Add further users from the Admin > Users screen.`);
    process.exit(1);
  }
  if (db.get('SELECT 1 AS x FROM users WHERE email = ?', [email])) {
    console.error(`A user with email ${email} already exists.`);
    process.exit(1);
  }
  const password = generateTemporaryPassword();
  const user = createUser({ role: 'ADMIN', name, email, passwordHash: await hashPassword(password), mustChangePassword: true });
  audit.log({ action: 'USER_CREATED', entityType: 'User', entityId: user.id, summary: 'Bootstrap admin created by create-admin script', details: { role: 'ADMIN', via: 'create-admin-script' } });
  console.log(`Admin created: ${email}`);
  console.log(`Temporary password (shown once, change it at first login): ${password}`);
} finally {
  closeDb();
}
