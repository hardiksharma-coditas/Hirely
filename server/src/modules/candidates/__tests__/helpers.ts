// Shared helpers for M3 tests.
import { clock, db, getConsentText, placeholderAvatarPng, placeholderPdf, type DomainEventType } from '../../../core';
import type { LoggedIn } from '../../../core/testing';

export const png = () => placeholderAvatarPng('t');
export const pdf = () => placeholderPdf();

/** A syntactically valid JPEG header (JFIF + SOF0 width×height) padded to `size` bytes. */
export function fakeJpeg(size: number, width = 400, height = 400): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]);
  const head = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, sos]);
  const body = Buffer.alloc(Math.max(0, size - head.length - 2), 0x11);
  return Buffer.concat([head, body, Buffer.from([0xff, 0xd9])]);
}

export function consent(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ accepted: true, consentTextVersion: getConsentText().version, method: 'WRITTEN', ...overrides });
}

let n = 0;
export interface CreateOpts {
  name?: string;
  email?: string;
  phone?: string;
  idDocumentType?: string;
  consent?: string | null;
  photo?: Buffer;
  photoName?: string;
  idDocument?: Buffer;
  confirmDuplicate?: boolean;
}

export function postCandidate(hr: LoggedIn, o: CreateOpts = {}) {
  n++;
  let r = hr.agent
    .post('/api/candidates')
    .field('name', o.name ?? `Asha Test ${n}`)
    .field('email', o.email ?? `asha${n}-${Date.now()}@example.test`)
    .field('phone', o.phone ?? `98${String(10000000 + n * 7919).slice(0, 8)}`)
    .field('position', 'Backend Engineer')
    .field('idDocumentType', o.idDocumentType ?? 'PASSPORT');
  if (o.consent !== null) r = r.field('consent', o.consent ?? consent());
  if (o.confirmDuplicate) r = r.field('confirmDuplicate', 'true');
  return r.attach('photo', o.photo ?? png(), o.photoName ?? 'photo.png').attach('idDocument', o.idDocument ?? pdf(), 'id.pdf');
}

export function eventsOf(type: DomainEventType) {
  return db
    .all<{ id: string; payload: string; actor_user_id: string | null }>('SELECT id, payload, actor_user_id FROM domain_events WHERE type = ? ORDER BY occurred_at, rowid', [type])
    .map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
}

export function slotStatus(id: string): string {
  return db.get<{ status: string }>('SELECT status FROM slots WHERE id = ?', [id])!.status;
}

export const inHours = (h: number) => new Date(clock.now().getTime() + h * 3_600_000).toISOString();
