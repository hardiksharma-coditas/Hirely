import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { audit, clock, db, events, fixtures } from '../../../core';
import { createTestApp, setupTestDb } from '../../../core/testing';
import { handleDomainEvent } from '../consumers';
import { formatRange } from '../email/format';
import { MemoryEmailSender, OutboxEmailSender, setEmailSender } from '../email/sender';
import { runNotificationSender } from '../outbox';
import { bookedScenario, candRef, emitBooked, notificationRows, setSetting, slotRef } from './helpers';

setupTestDb();

let mail: MemoryEmailSender;
const T0 = '2026-12-14T04:00:00.000Z';
const noJitter = { random: () => 0.5 };

beforeEach(() => {
  clock.set(T0);
  createTestApp(); // registers the M6 consumer
  mail = new MemoryEmailSender();
  setEmailSender(mail);
});
afterEach(() => setEmailSender(null));

const icsOf = (m: { attachments: Array<{ filename: string; content: Buffer | string }> }) => {
  const a = m.attachments.find((x) => x.filename.endsWith('.ics'));
  return a ? String(a.content) : null;
};

describe('round emails', () => {
  it('booking produces exactly 2 SENT emails with campus-local time and zone label (AC1)', async () => {
    const s = bookedScenario('2026-12-15T05:00:00.000Z');
    emitBooked(s);
    await events.flush();
    expect(notificationRows().map((r) => r.template_key).sort()).toEqual(['ROUND_BOOKED_CANDIDATE', 'ROUND_BOOKED_INTERVIEWER']);

    const counts = await runNotificationSender(clock.now(), noJitter);
    expect(counts.sent).toBe(2);
    expect(notificationRows().every((r) => r.status === 'SENT')).toBe(true);
    const toCand = mail.sent.find((m) => m.to[0] === s.candidateEmail)!;
    const toInt = mail.sent.find((m) => m.to[0] === s.interviewer.email)!;
    expect(toCand.subject).toBe('Interview scheduled: Backend Engineer, Round 1 on Tue 15 Dec 2026');
    expect(toCand.text).toContain('Tue 15 Dec 2026, 10:30–11:15 IST');
    expect(toCand.text).toContain('bring the ID document you submitted');
    expect(toInt.subject).toBe('New interview: Asha Candidate, Round 1, Tue 15 Dec 2026 10:30');
    expect(formatRange('2026-12-15T05:00:00.000Z', '2026-12-15T05:45:00.000Z', 'Asia/Kolkata')).toBe('Tue 15 Dec 2026, 10:30–11:15 IST');
    expect(audit.find({ action: 'NOTIFICATION_SENT' })).toHaveLength(2);
    // The audit trail never stores the raw address.
    expect(JSON.stringify(audit.find({ action: 'NOTIFICATION_SENT' }))).not.toContain(s.candidateEmail);
    // The domain event row is marked dispatched.
    expect(db.get<{ status: string }>('SELECT status FROM domain_events WHERE type = ?', ['round.booked'])!.status).toBe('DISPATCHED');
  });

  it('the same event_id dispatched twice creates no duplicate notifications (AC4)', async () => {
    const s = bookedScenario();
    const evt = emitBooked(s);
    await events.flush();
    handleDomainEvent(evt);
    handleDomainEvent(evt);
    events.dispatchPending();
    await events.flush();
    expect(notificationRows()).toHaveLength(2);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM processed_events WHERE event_id = ?', [evt.event_id])!.n).toBe(1);
  });

  it('a rolled-back state change produces no event and no email (AC5)', async () => {
    const s = bookedScenario();
    expect(() =>
      db.transaction(() => {
        emitBooked(s);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    await events.flush();
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM domain_events')!.n).toBe(0);
    expect(notificationRows()).toHaveLength(0);
  });

  it('reschedule to a different interviewer → 3 emails; same interviewer → 2 (AC2)', async () => {
    const s = bookedScenario();
    const other = fixtures.createUser({ role: 'INTERVIEWER', name: 'Olga Other' });
    const newSlot = fixtures.createSlot({ interviewerId: other.id, startAt: '2026-12-16T06:00:00.000Z' });
    events.emit('round.rescheduled', {
      round_id: s.roundId,
      round_number: 1,
      candidate: candRef(s.candidate, s.candidateEmail),
      old_slot: slotRef(s.slot, s.interviewer),
      new_slot: slotRef(newSlot, other),
      reason: 'Panel change',
    });
    await events.flush();
    const keys = notificationRows().map((r) => r.template_key).sort();
    expect(keys).toEqual(['ROUND_BOOKED_INTERVIEWER', 'ROUND_CANCELLED_INTERVIEWER', 'ROUND_RESCHEDULED_CANDIDATE']);
    await runNotificationSender(clock.now(), noJitter);
    expect(mail.sent.find((m) => m.to[0] === other.email)!.subject).toContain('New interview');
    expect(mail.sent.find((m) => m.to[0] === s.interviewer.email)!.subject).toContain('Interview cancelled');
    const cand = mail.sent.find((m) => m.to[0] === s.candidateEmail)!;
    expect(cand.text).toContain('Panel change');
    expect(cand.text).toMatch(/Was: Tue 15 Dec 2026, 10:30–11:15 IST/);

    const s2 = bookedScenario('2026-12-17T05:00:00.000Z');
    const sameSlot2 = fixtures.createSlot({ interviewerId: s2.interviewer.id, startAt: '2026-12-18T05:00:00.000Z' });
    db.run('DELETE FROM notifications');
    events.emit('round.rescheduled', {
      round_id: s2.roundId,
      round_number: 1,
      candidate: candRef(s2.candidate, s2.candidateEmail),
      old_slot: slotRef(s2.slot, s2.interviewer),
      new_slot: slotRef(sameSlot2, s2.interviewer),
    });
    await events.flush();
    expect(notificationRows().map((r) => r.template_key).sort()).toEqual(['ROUND_RESCHEDULED_CANDIDATE', 'ROUND_RESCHEDULED_INTERVIEWER']);
  });

  it('cancelling produces 2 emails; AUTO_AFTER_FAIL emails only the interviewer (AC3, D4)', async () => {
    const s = bookedScenario();
    events.emit('round.cancelled', { round_id: s.roundId, round_number: 1, candidate: candRef(s.candidate, s.candidateEmail), slot: slotRef(s.slot, s.interviewer), reason: 'Position closed' });
    await events.flush();
    expect(notificationRows().map((r) => r.template_key).sort()).toEqual(['ROUND_CANCELLED_CANDIDATE', 'ROUND_CANCELLED_INTERVIEWER']);

    const s2 = bookedScenario('2026-12-17T05:00:00.000Z');
    db.run('DELETE FROM notifications');
    events.emit('round.cancelled', {
      round_id: s2.roundId,
      round_number: 2,
      candidate: candRef(s2.candidate, s2.candidateEmail),
      slot: slotRef(s2.slot, s2.interviewer),
      reason: 'AUTO_AFTER_FAIL',
      cancel_reason_code: 'AUTO_AFTER_FAIL',
    });
    await events.flush();
    expect(notificationRows().map((r) => r.template_key)).toEqual(['ROUND_CANCELLED_INTERVIEWER']);
    await runNotificationSender(clock.now(), noJitter);
    expect(mail.sent.map((m) => m.to[0])).toEqual([s2.interviewer.email]);
    expect(mail.sent[0].text).not.toContain('AUTO_AFTER_FAIL');
  });

  it('booked then cancelled while the booked email is pending: booked SUPPRESSED, cancelled SENT (AC8)', async () => {
    const s = bookedScenario();
    emitBooked(s);
    await events.flush();
    fixtures.cancelRound({ roundId: s.roundId, by: s.hr.id });
    clock.advance(1000);
    events.emit('round.cancelled', { round_id: s.roundId, round_number: 1, candidate: candRef(s.candidate, s.candidateEmail), slot: slotRef(s.slot, s.interviewer) });
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    const rows = notificationRows();
    expect(rows.filter((r) => r.template_key.startsWith('ROUND_BOOKED_')).every((r) => r.status === 'SUPPRESSED')).toBe(true);
    expect(rows.filter((r) => r.template_key.startsWith('ROUND_CANCELLED_')).every((r) => r.status === 'SENT')).toBe(true);
    expect(mail.sent.every((m) => m.subject.startsWith('Interview cancelled'))).toBe(true);
    expect(audit.find({ action: 'NOTIFICATION_SUPPRESSED' })).toHaveLength(2);
  });

  it('.ics: same UID, SEQUENCE 0 → 1 → 2, METHOD REQUEST, REQUEST, CANCEL (AC9, O4)', async () => {
    setSetting('attach_ics', 1);
    const s = bookedScenario();
    const newSlot = fixtures.createSlot({ interviewerId: s.interviewer.id, startAt: '2026-12-16T05:00:00.000Z' });
    emitBooked(s);
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    clock.advance(60_000);
    events.emit('round.rescheduled', { round_id: s.roundId, round_number: 1, candidate: candRef(s.candidate, s.candidateEmail), old_slot: slotRef(s.slot, s.interviewer), new_slot: slotRef(newSlot, s.interviewer) });
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    clock.advance(60_000);
    events.emit('round.cancelled', { round_id: s.roundId, round_number: 1, candidate: candRef(s.candidate, s.candidateEmail), slot: slotRef(newSlot, s.interviewer) });
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);

    const toCand = mail.sent.filter((m) => m.to[0] === s.candidateEmail);
    expect(toCand).toHaveLength(3);
    const icss = toCand.map((m) => icsOf(m)!.replace(/\r\n /g, ''));
    const field = (ics: string, k: string) => new RegExp(`^${k}:(.*)$`, 'm').exec(ics)?.[1]?.trim();
    expect(icss.map((i) => field(i, 'METHOD'))).toEqual(['REQUEST', 'REQUEST', 'CANCEL']);
    expect(icss.map((i) => field(i, 'SEQUENCE'))).toEqual(['0', '1', '2']);
    expect(new Set(icss.map((i) => field(i, 'UID')))).toEqual(new Set([`round-${s.roundId}@localhost`]));
    expect(field(icss[0], 'DTSTART')).toBe('20261215T050000Z');
    expect(field(icss[1], 'DTSTART')).toBe('20261216T050000Z');
    expect(icss[2]).toContain('STATUS:CANCELLED');
    // ATTENDEE is the recipient only.
    expect(icss[0]).toContain(`mailto:${s.candidateEmail}`);
    expect(icss[0]).not.toContain(s.interviewer.email);
    expect(toCand[2].attachments[0].filename).toBe('cancel.ics');
    expect(db.get<{ calendar_sequence: number }>('SELECT calendar_sequence FROM interview_rounds WHERE id = ?', [s.roundId])!.calendar_sequence).toBe(2);
  });

  it('no .ics when attach_ics is off', async () => {
    setSetting('attach_ics', 0);
    const s = bookedScenario();
    emitBooked(s);
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    expect(mail.sent.every((m) => m.attachments.length === 0)).toBe(true);
  });

  it('uses the sender name/address and reply-to from Settings', async () => {
    setSetting('email_sender_address', 'talent@corp.example');
    setSetting('email_sender_name', 'Corp Talent');
    setSetting('email_reply_to', 'hr-desk@corp.example');
    const s = bookedScenario();
    emitBooked(s);
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    expect(mail.sent[0].from).toEqual({ address: 'talent@corp.example', name: 'Corp Talent' });
    expect(mail.sent[0].replyTo).toBe('hr-desk@corp.example');
    expect(mail.sent[0].text).toContain('— Corp Talent');
  });

  it('escapes variables in the HTML body', async () => {
    const s = bookedScenario();
    db.run('UPDATE candidates SET full_name = ? WHERE id = ?', ['<b>Eve</b>', s.candidate.id]);
    events.emit('round.booked', {
      round_id: s.roundId,
      round_number: 1,
      candidate: { ...candRef(s.candidate, s.candidateEmail), name: '<script>x</script>' },
      slot: slotRef(s.slot, s.interviewer),
    });
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    expect(mail.sent[0].html).not.toContain('<script>');
    expect(mail.sent[0].html).toContain('&lt;script&gt;');
  });
});

describe('gate rejection email to HR (T6.4, AC6, OQ-11)', () => {
  function emitRejected(candidateId: string, name: string, guardName = 'Gita Guard') {
    const guard = fixtures.createUser({ role: 'SECURITY', name: guardName });
    const v = fixtures.recordVerification({ candidateId, guardId: guard.id, decision: 'REJECTED', reasonCode: 'FACE_MISMATCH', reason: 'Face does not match photo' });
    events.emit('gate.rejected', {
      verification_id: v.verificationId,
      candidate: { candidate_id: candidateId, name, email: 'cand@example.test', position: 'Backend Engineer' },
      guard_user_id: guard.id,
      guard_name: guardName,
      reason: 'Face does not match photo',
      reason_code: 'FACE_MISMATCH',
      rejected_at: clock.nowIso(),
      next_round: { round_id: 'x', round_number: 2, start_at: '2026-12-15T09:30:00.000Z', interviewer_name: 'Ivan' },
    });
  }

  it('emails every active HR user (incl. the creator) with reason and guard name; no attachments or images', async () => {
    const s = bookedScenario();
    const hr2 = fixtures.createUser({ role: 'HR' });
    fixtures.createUser({ role: 'HR', active: false, email: 'gone-hr@example.test' });
    emitRejected(s.candidate.id, s.candidate.full_name);
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    expect(mail.sent.map((m) => m.to[0]).sort()).toEqual([s.hr.email, hr2.email].sort());
    const m = mail.sent[0];
    expect(m.subject).toMatch(/^Gate rejection: Asha Candidate \(Backend Engineer\) at Mon 14 Dec 2026, 09:30 IST$/);
    expect(m.text).toContain('Face does not match photo');
    expect(m.text).toContain('Gita Guard');
    expect(m.text).toContain('Round 2 on Tue 15 Dec 2026 at 15:00 IST with Ivan');
    expect(m.attachments).toHaveLength(0);
    expect(m.html).not.toMatch(/<img|data:image|\/api\/files/);
  });

  it('uses the configured HR inbox list plus the creator when set', async () => {
    const s = bookedScenario();
    fixtures.createUser({ role: 'HR', email: 'other-hr@example.test' });
    setSetting('hr_notification_emails', JSON.stringify(['hr-inbox@corp.example']));
    emitRejected(s.candidate.id, s.candidate.full_name);
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    expect(mail.sent.map((m) => m.to[0]).sort()).toEqual([s.hr.email, 'hr-inbox@corp.example'].sort());
  });
});

describe('retries and dead letters (AC7, T6.8)', () => {
  it('transient failures 3× → SENT on attempt 4 with retries at +1, +2, +4 min', async () => {
    const s = bookedScenario();
    emitBooked(s);
    await events.flush();
    db.run(`DELETE FROM notifications WHERE template_key = 'ROUND_BOOKED_INTERVIEWER'`);
    mail.failNext('transient', 3);
    const t0 = clock.now().getTime();
    const row = () => notificationRows()[0];

    await runNotificationSender(new Date(t0), noJitter);
    expect(row()).toMatchObject({ status: 'FAILED', attempts: 1, next_attempt_at: new Date(t0 + 60_000).toISOString() });
    // Not due yet → nothing happens.
    await runNotificationSender(new Date(t0 + 30_000), noJitter);
    expect(row().attempts).toBe(1);

    await runNotificationSender(new Date(t0 + 60_000), noJitter);
    expect(row()).toMatchObject({ status: 'FAILED', attempts: 2, next_attempt_at: new Date(t0 + 3 * 60_000).toISOString() });
    await runNotificationSender(new Date(t0 + 3 * 60_000), noJitter);
    expect(row()).toMatchObject({ status: 'FAILED', attempts: 3, next_attempt_at: new Date(t0 + 7 * 60_000).toISOString() });
    await runNotificationSender(new Date(t0 + 7 * 60_000), noJitter);
    expect(row()).toMatchObject({ status: 'SENT', attempts: 4 });
    expect(mail.sent).toHaveLength(1);
  });

  it('jitter stays within ±10 %', async () => {
    const { backoffMs } = await import('../outbox');
    expect(backoffMs(1, () => 0)).toBe(54_000);
    expect(backoffMs(1, () => 1)).toBe(66_000);
    expect(backoffMs(20, () => 0.5)).toBe(3_600_000);
  });

  it('a permanent error → DEAD after 1 attempt plus a NOTIFICATION_DEAD audit row', async () => {
    const s = bookedScenario();
    emitBooked(s);
    await events.flush();
    db.run(`DELETE FROM notifications WHERE template_key = 'ROUND_BOOKED_INTERVIEWER'`);
    mail.failNext('permanent');
    await runNotificationSender(clock.now(), noJitter);
    expect(notificationRows()[0]).toMatchObject({ status: 'DEAD', attempts: 1 });
    expect(audit.find({ action: 'NOTIFICATION_DEAD' })).toHaveLength(1);
  });

  it('gives up after notification_max_attempts transient failures', async () => {
    setSetting('notification_max_attempts', 2);
    const s = bookedScenario();
    emitBooked(s);
    await events.flush();
    db.run(`DELETE FROM notifications WHERE template_key = 'ROUND_BOOKED_INTERVIEWER'`);
    mail.failNext('transient', 5);
    await runNotificationSender(clock.now(), noJitter);
    await runNotificationSender(new Date(clock.now().getTime() + 120_000), noJitter);
    expect(notificationRows()[0]).toMatchObject({ status: 'DEAD', attempts: 2 });
  });

  it('a SENDING row whose lease expired (crashed worker) is picked up again', async () => {
    const s = bookedScenario();
    emitBooked(s);
    await events.flush();
    db.run(`UPDATE notifications SET status = 'SENDING', locked_until = ?`, [new Date(clock.now().getTime() + 60_000).toISOString()]);
    expect((await runNotificationSender(clock.now(), noJitter)).sent).toBe(0);
    expect((await runNotificationSender(new Date(clock.now().getTime() + 61_000), noJitter)).sent).toBe(2);
  });

  it('an invalid recipient address is SUPPRESSED, never sent', async () => {
    const s = bookedScenario();
    events.emit('round.booked', { round_id: s.roundId, round_number: 1, candidate: { ...candRef(s.candidate, s.candidateEmail), email: 'not-an-address' }, slot: slotRef(s.slot, s.interviewer) });
    await events.flush();
    await runNotificationSender(clock.now(), noJitter);
    const cand = notificationRows().find((r) => r.template_key === 'ROUND_BOOKED_CANDIDATE')!;
    expect(cand).toMatchObject({ status: 'SUPPRESSED', last_error: 'INVALID_RECIPIENT' });
    expect(mail.sent).toHaveLength(1);
  });
});

describe('dev outbox transport (O2)', () => {
  it('writes .eml, .json and the .ics attachment to the outbox folder', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'm6-outbox-'));
    try {
      setSetting('attach_ics', 1);
      setEmailSender(new OutboxEmailSender(dir));
      const s = bookedScenario();
      emitBooked(s);
      await events.flush();
      const c = await runNotificationSender(clock.now(), noJitter);
      expect(c.sent).toBe(2);
      const files = readdirSync(dir);
      expect(files.filter((f) => f.endsWith('.eml'))).toHaveLength(2);
      expect(files.filter((f) => f.endsWith('.json'))).toHaveLength(2);
      expect(files.filter((f) => f.endsWith('invite.ics'))).toHaveLength(2);
      const eml = readFileSync(path.join(dir, files.find((f) => f.endsWith('.eml'))!), 'utf8');
      expect(eml).toMatch(/Subject: /);
      expect(eml).toMatch(/text\/calendar/);
      const ics = readFileSync(path.join(dir, files.find((f) => f.endsWith('.ics'))!), 'utf8');
      expect(ics).toContain('BEGIN:VCALENDAR');
      expect(ics).toContain('METHOD:REQUEST');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
