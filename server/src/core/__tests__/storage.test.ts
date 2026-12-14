import { describe, expect, it } from 'vitest';
import {
  audit, clock, decryptField, blindIndex, encryptField, fixtures, makePng, placeholderAvatarPng, placeholderPdf,
  sniffContentType, storage, stripImageMetadata, db,
} from '..';
import type { AuthUser, StorageBackend } from '..';
import { anonymous, loginAs, setupTestDb } from '../testing';

setupTestDb();

const asAuth = (u: { id: string; name: string; email: string; role: AuthUser['role'] }): AuthUser => ({ ...u, active: true, mustChangePassword: false });

function jpegWithExif(): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const exifPayload = Buffer.from('Exif\0\0GPS-LATITUDE-12.97', 'binary');
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([0, exifPayload.length + 2]), exifPayload]);
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x07, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9]);
  return Buffer.concat([soi, app0, app1, sos]);
}

describe('PII column encryption', () => {
  it('round-trips, is not plaintext, and blind index is normalised', () => {
    const enc = encryptField('asha@example.test');
    expect(enc).not.toContain('asha');
    expect(enc.startsWith('v1:')).toBe(true);
    expect(decryptField(enc)).toBe('asha@example.test');
    expect(encryptField('x')).not.toBe(encryptField('x')); // random nonce
    expect(blindIndex(' ASHA@example.test ')).toBe(blindIndex('asha@example.test'));
  });
  it('candidate email/phone are stored encrypted', () => {
    const hr = fixtures.createUser({ role: 'HR' });
    const c = fixtures.createCandidate({ createdBy: hr.id, email: 'bob@example.test', withFiles: false });
    expect(c.email_enc).not.toContain('bob');
    expect(decryptField(c.email_enc)).toBe('bob@example.test');
    expect(db.get('SELECT id FROM candidates WHERE email_hash = ?', [blindIndex('BOB@example.test')])).toBeDefined();
  });
});

describe('file storage', () => {
  it('sniffs by magic bytes and strips EXIF from JPEG', () => {
    expect(sniffContentType(placeholderAvatarPng())).toBe('image/png');
    expect(sniffContentType(placeholderPdf())).toBe('application/pdf');
    const jpg = jpegWithExif();
    expect(sniffContentType(jpg)).toBe('image/jpeg');
    const stripped = stripImageMetadata(jpg, 'image/jpeg');
    expect(stripped.includes(Buffer.from('GPS-LATITUDE'))).toBe(false);
    expect(stripped.includes(Buffer.from('JFIF'))).toBe(true);
  });

  it('encrypts at rest and decrypts on read; rejects wrong type (415) and oversize (413)', () => {
    const hr = fixtures.createUser({ role: 'HR' });
    const png = placeholderAvatarPng('a');
    const f = storage.save({ kind: 'REGISTERED_PHOTO', data: png, uploadedBy: hr.id });
    expect(f.storage_key).not.toMatch(/photo|candidate|@/i);
    const raw = storage.readRaw(f.id)!;
    expect(raw.includes(png.subarray(0, 16))).toBe(false);
    expect(storage.read(f.id).data.equals(png)).toBe(true);
    expect(audit.find({ action: 'FILE_UPLOADED' })).toHaveLength(1);
    expect(() => storage.save({ kind: 'REGISTERED_PHOTO', data: placeholderPdf(), uploadedBy: hr.id })).toThrow(expect.objectContaining({ status: 415 }));
    const big = makePng(10, 10, () => [0, 0, 0]);
    const huge = Buffer.concat([big, Buffer.alloc(6 * 1024 * 1024)]);
    expect(() => storage.save({ kind: 'REGISTERED_PHOTO', data: huge, uploadedBy: hr.id })).toThrow(expect.objectContaining({ status: 413 }));
  });

  it('deletes the bytes if the surrounding transaction rolls back', () => {
    const hr = fixtures.createUser({ role: 'HR' });
    let key = '';
    expect(() =>
      db.transaction(() => {
        key = storage.save({ kind: 'REGISTERED_PHOTO', data: placeholderAvatarPng(), uploadedBy: hr.id }).storage_key;
        throw new Error('db failure');
      }),
    ).toThrow();
    expect(db.get('SELECT 1 FROM stored_files WHERE storage_key = ?', [key])).toBeUndefined();
  });

  it('signed URL works before expiry and fails after; TTL follows settings', async () => {
    const { user: hrUser } = await loginAs('HR');
    const c = fixtures.createCandidate({ createdBy: hrUser.id });
    db.run('UPDATE settings SET signed_url_ttl_seconds = 60 WHERE id = 1');
    const link = storage.issueSignedUrl(c.registered_photo_file_id!, asAuth(hrUser));
    expect(new Date(link.expiresAt).getTime() - clock.now().getTime()).toBeLessThanOrEqual(60_000);
    const ok = await anonymous().get(link.url);
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(ok.headers['cache-control']).toContain('no-store');
    clock.advance(61_000);
    const expired = await anonymous().get(link.url);
    expect(expired.status).toBe(403);
    expect(expired.body.error.code).toBe('LINK_EXPIRED');
    const tampered = await anonymous().get(link.url.slice(0, -2) + 'xx');
    expect(tampered.status).toBe(403);
    expect(audit.find({ action: 'FILE_LINK_ISSUED' })).toHaveLength(1);
  });

  it('GET /api/files/:id/link enforces the access matrix', async () => {
    const hr = await loginAs('HR');
    const admin = await loginAs('ADMIN');
    const iv = await loginAs('INTERVIEWER');
    const otherIv = await loginAs('INTERVIEWER');
    const guard = await loginAs('SECURITY');
    const c = fixtures.createCandidate({ createdBy: hr.user.id });
    const photo = c.registered_photo_file_id!;
    const idDoc = c.id_document_file_id!;

    expect((await hr.agent.get(`/api/files/${idDoc}/link`)).status).toBe(200);
    expect((await admin.agent.get(`/api/files/${photo}/link`)).status).toBe(403);
    expect((await iv.agent.get(`/api/files/${photo}/link`)).status).toBe(404); // not assigned yet
    expect((await guard.agent.get(`/api/files/${photo}/link`)).status).toBe(404); // not scheduled today

    const slot = fixtures.createSlot({ interviewerId: iv.user.id, startAt: new Date(clock.now().getTime() + 5 * 60_000) });
    fixtures.bookRound({ candidateId: c.id, slotId: slot.id, bookedBy: hr.user.id });
    expect((await iv.agent.get(`/api/files/${photo}/link`)).status).toBe(200);
    expect((await iv.agent.get(`/api/files/${idDoc}/link`)).status).toBe(403); // interviewers never get the ID
    expect((await otherIv.agent.get(`/api/files/${photo}/link`)).status).toBe(404);
    expect((await guard.agent.get(`/api/files/${idDoc}/link`)).status).toBe(200); // round today
    expect(audit.find({ action: 'FILE_ACCESS_DENIED' }).length).toBeGreaterThanOrEqual(4);
  });

  it('purge deletes bytes, keeps rows, sets markers and makes links 410; idempotent', async () => {
    const hr = await loginAs('HR');
    const c = fixtures.createCandidate({ createdBy: hr.user.id });
    const photo = c.registered_photo_file_id!;
    expect(storage.delete(photo, 'RETENTION')).toEqual({ deleted: true });
    expect(storage.readRaw(photo)).toBeNull();
    expect(storage.get(photo)!.purged_at).not.toBeNull();
    expect(storage.delete(photo)).toEqual({ deleted: false, alreadyPurged: true });
    const res = await hr.agent.get(`/api/files/${photo}/link`);
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('FILE_PURGED');
    storage.delete(c.id_document_file_id!);
    expect(db.get<{ files_purged_at: string | null }>('SELECT files_purged_at FROM candidates WHERE id = ?', [c.id])!.files_purged_at).not.toBeNull();
  });

  it('purge refuses while the candidate is on campus, and leaves the row unmarked if the backend fails', () => {
    const hr = fixtures.createUser({ role: 'HR' });
    const guard = fixtures.createUser({ role: 'SECURITY' });
    const c = fixtures.createCandidate({ createdBy: hr.id });
    fixtures.recordVerification({ candidateId: c.id, guardId: guard.id, decision: 'APPROVED', withFiles: false });
    expect(storage.delete(c.registered_photo_file_id!)).toEqual({ deleted: false, skipped: 'OPEN_VISIT' });
    const failing: StorageBackend = { write() {}, read: () => null, exists: () => true, delete() { throw new Error('S3 down'); } };
    const prev = storage.setBackend(failing);
    try {
      expect(() => storage.delete(c.id_document_file_id!, 'SUPERSEDED')).toThrow('S3 down');
    } finally {
      storage.setBackend(prev);
    }
    expect(storage.get(c.id_document_file_id!)!.purged_at).toBeNull();
  });

  it('computes purge_after = last round end + retention days', () => {
    const hr = fixtures.createUser({ role: 'HR' });
    const iv = fixtures.createUser({ role: 'INTERVIEWER' });
    const c = fixtures.createCandidate({ createdBy: hr.id });
    const end = new Date(Date.UTC(2027, 0, 10, 6, 0));
    const s = fixtures.createSlot({ interviewerId: iv.id, startAt: new Date(end.getTime() - 45 * 60_000), endAt: end });
    fixtures.bookRound({ candidateId: c.id, slotId: s.id, bookedBy: hr.id });
    expect(storage.get(c.registered_photo_file_id!)!.purge_after).toBe(new Date(end.getTime() + 15 * 86_400_000).toISOString());
  });
});
