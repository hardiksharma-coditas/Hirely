import { describe, expect, it } from 'vitest';
import { audit, db, fixtures } from '..';
import type { AuditAction } from '..';
import { setupTestDb } from '../testing';

setupTestDb();

describe('audit service', () => {
  it('writes a row with actor, role snapshot, entity and details', () => {
    const u = fixtures.createUser({ role: 'HR' });
    const id = audit.log({ actorId: u.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: 's1', details: { startAt: 'x' } });
    const [row] = audit.find({ action: 'SLOT_CREATED' });
    expect(row.id).toBe(id);
    expect(row).toMatchObject({ actor_type: 'USER', actor_user_id: u.id, actor_role: 'HR', entity_type: 'Slot', entity_id: 's1', summary: 'Slot created' });
    expect(row.details).toEqual({ startAt: 'x' });
  });

  it('defaults to a SYSTEM actor when no actor is given', () => {
    audit.log({ action: 'RETENTION_PURGE_RUN', entityType: 'Job', details: { files: 3 } });
    expect(audit.find({ action: 'RETENTION_PURGE_RUN' })[0]).toMatchObject({ actor_type: 'SYSTEM', actor_user_id: null });
  });

  it('rejects unknown actions', () => {
    expect(() => audit.log({ action: 'NOT_A_THING' as AuditAction, entityType: 'Job' })).toThrow(/Unknown audit action/);
  });

  it('strips deny-listed keys at any depth', () => {
    audit.log({
      action: 'USER_CREATED',
      entityType: 'User',
      details: { role: 'HR', email: 'a@b.c', nested: { phone: '123', password: 'x', keep: 1 }, list: [{ token: 't', ok: true }] },
    });
    expect(audit.find({ action: 'USER_CREATED' })[0].details).toEqual({ role: 'HR', nested: { keep: 1 }, list: [{ ok: true }] });
  });

  it('a row written in a rolled-back transaction does not exist', () => {
    expect(() =>
      db.transaction(() => {
        audit.log({ action: 'SLOT_CANCELLED', entityType: 'Slot', entityId: 'zz' });
        throw new Error('rollback');
      }),
    ).toThrow();
    expect(audit.find({ action: 'SLOT_CANCELLED' })).toHaveLength(0);
  });
});
