// npm run seed            — seed an EMPTY dev database (skips if users already exist)
// npm run db:reset        — delete the dev database + storage, re-migrate, then seed
// Refuses to run when APP_ENV=production.
import { existsSync, rmSync } from 'node:fs';
import { hashPassword } from '../core/auth';
import { clock } from '../core/clock';
import { config } from '../core/config';
import { closeDb, db } from '../core/db';
import { initDb } from '../core/bootstrap';
import {
  bookRound,
  cancelRound,
  cancelSlot,
  checkOutVisit,
  completeRound,
  createCandidate,
  createSlot,
  createUser,
  recordVerification,
} from '../core/fixtures';
import { storage } from '../core/storage';
import { events } from '../core/events';

if (config.env === 'production') {
  console.error('Refusing to seed: APP_ENV=production.');
  process.exit(1);
}

const reset = process.argv.includes('--reset');
if (reset) {
  for (const suffix of ['', '-wal', '-shm']) rmSync(config.databasePath + suffix, { force: true });
  if (existsSync(config.storageDir)) rmSync(config.storageDir, { recursive: true, force: true });
  console.log('Dev database and storage deleted.');
}

initDb();

const existing = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')!.n;
if (existing > 0) {
  console.log(`Database already has ${existing} users — skipping. Use "npm run db:reset" to wipe and reseed.`);
  closeDb();
  process.exit(0);
}

const password = config.seedPassword ?? 'Campus-Dev-2026!';
const passwordHash = await hashPassword(password);

const base = clock.now().getTime();
const min = (m: number) => new Date(base + m * 60_000).toISOString();
/** Run fn as if the clock read `iso` (so cached completion times look realistic). */
function at<T>(iso: string, fn: () => T): T {
  clock.set(iso);
  try {
    return fn();
  } finally {
    clock.reset();
  }
}

db.transaction(() => {
  db.run(`UPDATE settings SET email_sender_address = 'no-reply@example.com', updated_at = ? WHERE id = 1`, [clock.nowIso()]);

  const mk = (role: 'ADMIN' | 'HR' | 'INTERVIEWER' | 'SECURITY', name: string, email: string) =>
    createUser({ role, name, email, passwordHash, mustChangePassword: false });
  const admin = mk('ADMIN', 'Asha Admin', 'admin@example.com');
  const hr = mk('HR', 'Harini HR', 'hr@example.com');
  const i1 = mk('INTERVIEWER', 'Ravi Iyer', 'interviewer@example.com');
  const i2 = mk('INTERVIEWER', 'Meera Das', 'interviewer2@example.com');
  const guard = mk('SECURITY', 'Suresh Guard', 'security@example.com');
  createUser({ role: 'HR', name: 'Inactive HR', email: 'hr.inactive@example.com', passwordHash, active: false, mustChangePassword: false });
  void admin;

  const slot = (iid: string, startMin: number, dur = 45) => createSlot({ interviewerId: iid, startAt: min(startMin), durationMinutes: dur, createdBy: hr.id });
  const cand = (name: string, position: string, createdAt?: string) =>
    createCandidate({ createdBy: hr.id, name, position, email: `${name.toLowerCase()}@example.test`, createdAt });

  // Asha — SCHEDULED, 2 rounds today (the V1 walkthrough candidate)
  const asha = cand('Asha', 'Backend Engineer');
  bookRound({ candidateId: asha.id, slotId: slot(i1.id, 60).id, bookedBy: hr.id });
  bookRound({ candidateId: asha.id, slotId: slot(i2.id, 150).id, bookedBy: hr.id });

  // Bilal — CHECKED_IN, round 1 PASS, round 2 pending
  const bilal = cand('Bilal', 'QA Engineer');
  const b1 = bookRound({ candidateId: bilal.id, slotId: slot(i1.id, -120).id, bookedBy: hr.id });
  bookRound({ candidateId: bilal.id, slotId: slot(i2.id, 90).id, bookedBy: hr.id });
  at(min(-130), () => recordVerification({ candidateId: bilal.id, guardId: guard.id, decision: 'APPROVED' }));
  at(min(-75), () => completeRound({ roundId: b1.id, by: i1.id, result: 'PASS' }));

  // Chen — INTERVIEW_COMPLETE on campus, completed 20 min ago (overstay alert due)
  const chen = cand('Chen', 'Data Analyst');
  const c1 = bookRound({ candidateId: chen.id, slotId: slot(i2.id, -90).id, bookedBy: hr.id });
  at(min(-100), () => recordVerification({ candidateId: chen.id, guardId: guard.id, decision: 'APPROVED' }));
  at(min(-20), () => completeRound({ roundId: c1.id, by: i2.id, result: 'PASS' }));

  // Divya — CHECKED_OUT
  const divya = cand('Divya', 'Frontend Engineer');
  const d1 = bookRound({ candidateId: divya.id, slotId: slot(i1.id, -190).id, bookedBy: hr.id });
  const dv = at(min(-200), () => recordVerification({ candidateId: divya.id, guardId: guard.id, decision: 'APPROVED' }));
  at(min(-150), () => completeRound({ roundId: d1.id, by: i1.id, result: 'HOLD' }));
  at(min(-140), () => checkOutVisit({ visitId: dv.visitId!, by: guard.id }));

  // Eli — REJECTED_AT_GATE
  const eli = cand('Eli', 'DevOps Engineer');
  bookRound({ candidateId: eli.id, slotId: slot(i2.id, 30).id, bookedBy: hr.id });
  at(min(-30), () =>
    recordVerification({ candidateId: eli.id, guardId: guard.id, decision: 'REJECTED', reasonCode: 'FACE_MISMATCH', reason: 'Photo does not match the person at the gate' }),
  );

  // Farah — FAIL in round 1 of 3, still on campus (complete by "rejected partway")
  const farah = cand('Farah', 'Product Manager');
  const f1 = bookRound({ candidateId: farah.id, slotId: slot(i1.id, -70).id, bookedBy: hr.id });
  const f2 = bookRound({ candidateId: farah.id, slotId: slot(i2.id, 210).id, bookedBy: hr.id });
  const f3 = bookRound({ candidateId: farah.id, slotId: slot(i1.id, 240).id, bookedBy: hr.id });
  at(min(-80), () => recordVerification({ candidateId: farah.id, guardId: guard.id, decision: 'APPROVED' }));
  at(min(-25), () => {
    completeRound({ roundId: f1.id, by: i1.id, result: 'FAIL' });
    cancelRound({ roundId: f2.id, by: i1.id, reason: 'AUTO_AFTER_FAIL', code: 'AUTO_AFTER_FAIL' });
    cancelRound({ roundId: f3.id, by: i1.id, reason: 'AUTO_AFTER_FAIL', code: 'AUTO_AFTER_FAIL' });
  });

  // Gopal — UNSCHEDULED
  cand('Gopal', 'Support Engineer');

  // Hana — process 20 days ago; files past purge_after (for V3 / the purge job)
  const hanaStart = -20 * 24 * 60;
  const hana = at(min(hanaStart - 60 * 24), () => cand('Hana', 'Designer'));
  const h1 = at(min(hanaStart - 60 * 24), () => bookRound({ candidateId: hana.id, slotId: slot(i1.id, hanaStart).id, bookedBy: hr.id }));
  const hv = at(min(hanaStart - 10), () => recordVerification({ candidateId: hana.id, guardId: guard.id, decision: 'APPROVED' }));
  at(min(hanaStart + 50), () => completeRound({ roundId: h1.id, by: i1.id, result: 'PASS' }));
  at(min(hanaStart + 60), () => checkOutVisit({ visitId: hv.visitId!, by: guard.id }));
  storage.recomputePurgeAfter(hana.id);

  // Spare FREE slots (later today and tomorrow) + one CANCELLED slot
  slot(i1.id, 120);
  slot(i1.id, 300);
  slot(i2.id, 270);
  for (const [iid, offs] of [[i1.id, [24 * 60, 24 * 60 + 60, 24 * 60 + 120, 24 * 60 + 180]], [i2.id, [24 * 60 + 30, 24 * 60 + 90, 24 * 60 + 150, 24 * 60 + 210]]] as const) {
    for (const o of offs) slot(iid, o);
  }
  const cancelled = slot(i2.id, 330);
  cancelSlot(cancelled.id, i2.id, 'Interviewer unavailable');
});

const states = db.all<{ full_name: string; state: string }>('SELECT full_name, state FROM candidates ORDER BY created_at');
console.log('\nSeed complete.\n');
console.log('Users (password for all: ' + password + ')');
for (const u of db.all<{ email: string; role: string; active: number }>('SELECT email, role, active FROM users ORDER BY role, email')) {
  console.log(`  ${u.role.padEnd(12)} ${u.email}${u.active ? '' : '  (inactive)'}`);
}
console.log('\nCandidates:');
for (const c of states) console.log(`  ${c.full_name.padEnd(8)} ${c.state}`);
await events.flush();
closeDb();
