// M3 candidates: create/edit, uploads, consent, signed URLs, permissions (spec 03 AC 1–4, 13, 15–16).
import { describe, expect, it } from 'vitest';
import { audit, clock, db, fixtures, storage } from '../../../core';
import { anonymous, createTestApp, loginAs, setupTestDb } from '../../../core/testing';
import { consent, fakeJpeg, inHours, pdf, png, postCandidate } from './helpers';

setupTestDb();

describe('POST /api/candidates (T3.1, T3.2)', () => {
  it('creates a candidate with photo, ID, consent and audit rows (AC1)', async () => {
    createTestApp();
    const hr = await loginAs('HR');
    const res = await postCandidate(hr, { photo: fakeJpeg(2 * 1024 * 1024), photoName: 'p.jpg', idDocument: Buffer.concat([pdf(), Buffer.alloc(4 * 1024 * 1024, 0x20)]) });
    expect(res.status).toBe(201);
    const c = res.body;
    expect(c.status).toBe('UNSCHEDULED');
    expect(c.files.photo.present).toBe(true);
    expect(c.files.idDocument.present).toBe(true);
    expect(c.consents).toHaveLength(1);
    expect(c.consents[0]).toMatchObject({ scope: 'PHOTO_AND_ID', method: 'WRITTEN' });
    expect(c.phone).toMatch(/^\+91\d{10}$/);
    const json = JSON.stringify(c);
    expect(json).not.toMatch(/\/api\/files\//);
    expect(json).not.toMatch(/storage_key|\/files\/\d{4}\//);
    const row = db.get<{ email_enc: string; current_consent_id: string }>('SELECT email_enc, current_consent_id FROM candidates WHERE id = ?', [c.id])!;
    expect(row.email_enc).not.toContain('@');
    expect(row.current_consent_id).toBeTruthy();
    expect(audit.find({ action: 'CANDIDATE_CREATED', entityId: c.id })).toHaveLength(1);
    expect(audit.find({ action: 'CONSENT_RECORDED', candidateId: c.id })).toHaveLength(1);
    // no PII in audit metadata
    expect(JSON.stringify(audit.find({ candidateId: c.id }))).not.toContain(c.email);
  });

  it('rejects missing consent with 422 and writes nothing (AC2)', async () => {
    const hr = await loginAs('HR');
    const res = await postCandidate(hr, { consent: null });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('CONSENT_REQUIRED');
    const notAccepted = await postCandidate(hr, { consent: JSON.stringify({ accepted: false, consentTextVersion: 'x', method: 'WRITTEN' }) });
    expect(notAccepted.body.error.code).toBe('CONSENT_REQUIRED');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM candidates')!.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM stored_files')!.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM consents')!.n).toBe(0);
  });

  it('rejects a stale consent text version', async () => {
    const hr = await loginAs('HR');
    const res = await postCandidate(hr, { consent: consent({ consentTextVersion: '2020-01-v0' }) });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('CONSENT_VERSION_STALE');
  });

  it('checks file size and type by content (AC3)', async () => {
    const hr = await loginAs('HR');
    const big = await postCandidate(hr, { photo: fakeJpeg(6 * 1024 * 1024), photoName: 'big.jpg' });
    expect(big.status).toBe(413);
    const gif = await postCandidate(hr, { photo: Buffer.from('GIF89a' + 'x'.repeat(100)), photoName: 'a.gif' });
    expect(gif.status).toBe(415);
    const disguised = await postCandidate(hr, { photo: pdf(), photoName: 'photo.jpg' });
    expect(disguised.status).toBe(415);
    const small = await postCandidate(hr, { photo: fakeJpeg(5000, 100, 100), photoName: 's.jpg' });
    expect(small.status).toBe(422);
    expect(small.body.error.code).toBe('PHOTO_TOO_SMALL');
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM candidates')!.n).toBe(0);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM stored_files')!.n).toBe(0);
  });

  it('validates fields and requires the OTHER description', async () => {
    const hr = await loginAs('HR');
    const bad = await postCandidate(hr, { email: 'not-an-email' });
    expect(bad.status).toBe(400);
    const other = await postCandidate(hr, { idDocumentType: 'OTHER' });
    expect(other.status).toBe(400);
    const phone = await postCandidate(hr, { phone: '12' });
    expect(phone.status).toBe(400);
  });

  it('accepts Aadhaar only when confirmed masked (OQ-8)', async () => {
    const hr = await loginAs('HR');
    const unmasked = await postCandidate(hr, { idDocumentType: 'AADHAAR' });
    expect(unmasked.status).toBe(422);
    expect(unmasked.body.error.code).toBe('AADHAAR_MASK_REQUIRED');
    const masked = await postCandidate(hr, { idDocumentType: 'AADHAAR', consent: consent({ aadhaarMasked: true }) });
    expect(masked.status).toBe(201);
  });

  it('warns on duplicates and proceeds with confirmDuplicate', async () => {
    const hr = await loginAs('HR');
    const first = await postCandidate(hr, { email: 'dup@example.test', phone: '9876500001' });
    expect(first.status).toBe(201);
    const dup = await postCandidate(hr, { email: 'DUP@example.test', phone: '9876500002' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('POSSIBLE_DUPLICATE');
    expect(dup.body.error.details.candidateIds).toEqual([first.body.id]);
    const ok = await postCandidate(hr, { email: 'dup@example.test', phone: '9876500002', confirmDuplicate: true });
    expect(ok.status).toBe(201);
  });
});

describe('edit, file replacement and signed URLs', () => {
  it('PATCH updates fields with optimistic locking', async () => {
    const hr = await loginAs('HR');
    const c = (await postCandidate(hr)).body;
    const ok = await hr.agent.patch(`/api/candidates/${c.id}`).send({ position: 'Staff Engineer', version: c.version });
    expect(ok.status).toBe(200);
    expect(ok.body.position).toBe('Staff Engineer');
    expect(ok.body.version).toBe(c.version + 1);
    const stale = await hr.agent.patch(`/api/candidates/${c.id}`).send({ position: 'X', version: c.version });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const a = audit.find({ action: 'CANDIDATE_UPDATED', entityId: c.id });
    expect(a[0].details).toEqual({ fields: ['position'] });
  });

  it('issues short-lived signed URLs to HR only (AC4)', async () => {
    const hr = await loginAs('HR');
    const c = (await postCandidate(hr)).body;
    const res = await hr.agent.get(`/api/candidates/${c.id}/files/photo/url`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    const ttl = new Date(res.body.expiresAt).getTime() - clock.now().getTime();
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(5 * 60_000 + 1000);
    const file = await anonymous().get(res.body.url);
    expect(file.status).toBe(200);
    expect(audit.find({ action: 'CANDIDATE_FILE_ACCESSED', entityId: c.id })).toHaveLength(1);
    clock.set(new Date(Date.now() + 6 * 60_000));
    const expired = await anonymous().get(res.body.url);
    expect(expired.status).toBe(403);
    clock.reset();
    for (const role of ['INTERVIEWER', 'SECURITY', 'ADMIN'] as const) {
      const other = await loginAs(role);
      const r = await other.agent.get(`/api/candidates/${c.id}/files/photo/url`);
      expect(r.status).toBe(403);
    }
  });

  it('blocks replacement while CHECKED_IN, otherwise replaces and deletes the old file (AC13)', async () => {
    const hr = await loginAs('HR');
    const c = (await postCandidate(hr)).body;
    const oldId = db.get<{ registered_photo_file_id: string }>('SELECT registered_photo_file_id FROM candidates WHERE id = ?', [c.id])!.registered_photo_file_id;

    const replaced = await hr.agent
      .put(`/api/candidates/${c.id}/photo`)
      .field('consent', consent({ method: 'EMAIL' }))
      .field('version', String(c.version))
      .attach('photo', png(), 'new.png');
    expect(replaced.status).toBe(200);
    expect(replaced.body.consents).toHaveLength(2);
    expect(replaced.body.consents[0].scope).toBe('PHOTO');
    expect(storage.get(oldId)!.purged_at).toBeTruthy();
    expect(storage.readRaw(oldId)).toBeNull();
    expect(audit.find({ action: 'CANDIDATE_PHOTO_REPLACED', entityId: c.id })).toHaveLength(1);

    // now check the candidate in
    const iv = fixtures.createUser({ role: 'INTERVIEWER' });
    const slot = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(1) });
    fixtures.bookRound({ candidateId: c.id, slotId: slot.id, bookedBy: hr.user.id });
    fixtures.recordVerification({ candidateId: c.id, guardId: fixtures.createUser({ role: 'SECURITY' }).id, decision: 'APPROVED' });
    const v = (await hr.agent.get(`/api/candidates/${c.id}`)).body.version;
    const blocked = await hr.agent
      .put(`/api/candidates/${c.id}/id-document`)
      .field('consent', consent())
      .field('version', String(v))
      .field('idDocumentType', 'PAN')
      .attach('idDocument', pdf(), 'id.pdf');
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('CANDIDATE_ON_CAMPUS');
  });

  it('replacing the ID needs consent', async () => {
    const hr = await loginAs('HR');
    const c = (await postCandidate(hr)).body;
    const res = await hr.agent.put(`/api/candidates/${c.id}/id-document`).field('version', String(c.version)).attach('idDocument', pdf(), 'id.pdf');
    expect(res.status).toBe(422);
  });

  it('serves the current consent text', async () => {
    const hr = await loginAs('HR');
    const res = await hr.agent.get('/api/consent-text/current');
    expect(res.status).toBe(200);
    expect(res.body.version).toBeTruthy();
    expect(res.body.text).toContain('Digital Personal Data Protection Act');
  });
});

describe('withdraw consent (OQ-19)', () => {
  it('deletes the files, cancels scheduled rounds and blocks booking', async () => {
    createTestApp();
    const hr = await loginAs('HR');
    const c = (await postCandidate(hr)).body;
    const iv = fixtures.createUser({ role: 'INTERVIEWER' });
    const slot = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(24) });
    const booked = await hr.agent.post(`/api/candidates/${c.id}/rounds`).send({ slotId: slot.id });
    expect(booked.status).toBe(201);
    const res = await hr.agent.post(`/api/candidates/${c.id}/consent/withdraw`).send({ reason: 'Candidate emailed' });
    expect(res.status).toBe(200);
    expect(res.body.consentWithdrawn).toBe(true);
    expect(res.body.files.photo.present).toBe(false);
    expect(res.body.filesPurgedAt).toBeTruthy();
    expect(res.body.rounds[0].status).toBe('CANCELLED');
    expect(db.get<{ status: string }>('SELECT status FROM slots WHERE id = ?', [slot.id])!.status).toBe('FREE');
    const slot2 = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(48) });
    const again = await hr.agent.post(`/api/candidates/${c.id}/rounds`).send({ slotId: slot2.id });
    expect(again.body.error.code).toBe('CANDIDATE_FILES_MISSING');
  });
});

describe('list and detail (T3.7)', () => {
  it('lists with search, status filter and next round', async () => {
    const hr = await loginAs('HR');
    const a = (await postCandidate(hr, { name: 'Zara Khan', email: 'zara@example.test', phone: '9811111111' })).body;
    const b = (await postCandidate(hr, { name: 'Ravi Patel' })).body;
    const iv = fixtures.createUser({ role: 'INTERVIEWER', name: 'Ivy Interviewer' });
    const slot = fixtures.createSlot({ interviewerId: iv.id, startAt: inHours(2) });
    fixtures.bookRound({ candidateId: b.id, slotId: slot.id, bookedBy: hr.user.id });
    fixtures.recordVerification({ candidateId: b.id, guardId: fixtures.createUser({ role: 'SECURITY' }).id, decision: 'APPROVED' });

    const all = await hr.agent.get('/api/candidates');
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    expect(all.body.items[0].id).toBe(b.id); // next round first
    expect(all.body.items[0].nextRound).toMatchObject({ roundNumber: 1, interviewerName: 'Ivy Interviewer' });

    const checkedIn = await hr.agent.get('/api/candidates').query({ status: 'CHECKED_IN' });
    expect(checkedIn.body.items.map((i: { id: string }) => i.id)).toEqual([b.id]);
    const detail = await hr.agent.get(`/api/candidates/${b.id}`);
    expect(detail.body.status).toBe(checkedIn.body.items[0].status);
    expect(detail.body.stateView.onCampus).toBe(true);
    expect(detail.body.campusVisit.checkedInAt).toBeTruthy();

    expect((await hr.agent.get('/api/candidates').query({ q: 'zara' })).body.items.map((i: { id: string }) => i.id)).toEqual([a.id]);
    expect((await hr.agent.get('/api/candidates').query({ q: 'ZARA@example.test' })).body.items).toHaveLength(1);
    expect((await hr.agent.get('/api/candidates').query({ q: '+91 98111 11111' })).body.items).toHaveLength(1);
    expect((await hr.agent.get('/api/candidates').query({ status: ['UNSCHEDULED', 'SCHEDULED'] })).body.items.map((i: { id: string }) => i.id)).toEqual([a.id]);
  });
});

describe('permissions (AC16, D8)', () => {
  it('denies every M3 endpoint to INTERVIEWER, SECURITY and ADMIN', async () => {
    const hr = await loginAs('HR');
    const c = (await postCandidate(hr)).body;
    const fake = '00000000-0000-4000-8000-000000000000';
    for (const role of ['INTERVIEWER', 'SECURITY', 'ADMIN'] as const) {
      const u = await loginAs(role);
      const calls = [
        u.agent.get('/api/candidates'),
        u.agent.get(`/api/candidates/${c.id}`),
        u.agent.patch(`/api/candidates/${c.id}`).send({ name: 'X', version: 1 }),
        u.agent.post('/api/candidates').send({}),
        u.agent.get(`/api/candidates/${c.id}/files/id-document/url`),
        u.agent.get('/api/consent-text/current'),
        u.agent.get('/api/slots/bookable'),
        u.agent.post(`/api/candidates/${c.id}/rounds`).send({ slotId: fake }),
        u.agent.post(`/api/rounds/${fake}/reschedule`).send({ newSlotId: fake }),
        u.agent.post(`/api/rounds/${fake}/cancel`).send({ reason: 'nope' }),
        u.agent.post(`/api/candidates/${c.id}/consent/withdraw`).send({ reason: 'nope' }),
      ];
      for (const [i, r] of (await Promise.all(calls)).entries()) {
        expect(r.status, `${role} call #${i}`).toBe(403);
        expect(JSON.stringify(r.body)).not.toContain(c.email);
      }
    }
    expect((await anonymous().get('/api/candidates')).status).toBe(401);
  });
});
