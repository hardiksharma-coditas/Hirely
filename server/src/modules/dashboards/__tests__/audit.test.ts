import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { audit, clock, db, getDb } from '../../../core';
import { anonymous, createTestApp, fixtures, loginAs, setupTestDb } from '../../../core/testing';
import { csvCell } from '../auditLog';

setupTestDb();

const NOW = '2026-12-14T05:00:00.000Z';

beforeEach(() => {
  clock.set(NOW);
  createTestApp();
});

type Item = { id: string; action: string; actor: { id: string; name: string; active: boolean } | null; entity: { type: string; id: string; label: string | null }; details: Record<string, unknown> | null; summary: string };

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') row.push(cell), (cell = '');
    else if (ch === '\r') continue;
    else if (ch === '\n') row.push(cell), rows.push(row), (row = []), (cell = '');
    else cell += ch;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows;
}

describe('audit log list & filters (AC 10, 12)', () => {
  it('filters by actor, SYSTEM, action, entity and date; combined filters AND', async () => {
    const admin = fixtures.createUser({ role: 'ADMIN' });
    const hr = fixtures.createUser({ role: 'HR', name: 'Hema HR' });
    audit.log({ actorId: hr.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: 'slot-1' });
    audit.log({ actorId: hr.id, action: 'SLOT_CANCELLED', entityType: 'Slot', entityId: 'slot-1' });
    audit.log({ actorId: admin.id, action: 'USER_CREATED', entityType: 'User', entityId: hr.id });
    audit.log({ action: 'OVERSTAY_ALERT_RAISED', entityType: 'CampusVisit', entityId: 'v-1' });
    clock.set('2026-12-01T05:00:00.000Z');
    audit.log({ actorId: hr.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: 'slot-old' });
    clock.set(NOW);

    const { agent } = await loginAs(admin);
    const ids = async (qs: string) => {
      const res = await agent.get(`/api/audit-logs${qs}`);
      expect(res.status, qs).toBe(200);
      return (res.body.items as Item[]).map((i) => i.action).sort();
    };
    expect(await ids('')).toEqual(['OVERSTAY_ALERT_RAISED', 'SLOT_CANCELLED', 'SLOT_CREATED', 'USER_CREATED']);
    expect(await ids(`?actor_id=${hr.id}`)).toEqual(['SLOT_CANCELLED', 'SLOT_CREATED']);
    expect(await ids('?actor_id=SYSTEM')).toEqual(['OVERSTAY_ALERT_RAISED']);
    expect(await ids('?action=SLOT_CREATED&action=USER_CREATED')).toEqual(['SLOT_CREATED', 'USER_CREATED']);
    expect(await ids('?entity_type=Slot&entity_id=slot-1')).toEqual(['SLOT_CANCELLED', 'SLOT_CREATED']);
    expect(await ids(`?actor_id=${hr.id}&action=SLOT_CREATED`)).toEqual(['SLOT_CREATED']);
    expect(await ids('?from=2026-11-25T00:00:00Z&to=2026-12-02T00:00:00Z')).toEqual(['SLOT_CREATED']);

    const sys = await agent.get('/api/audit-logs?actor_id=SYSTEM');
    expect(sys.body.items[0].actor).toBeNull();
    const withActor = await agent.get(`/api/audit-logs?actor_id=${hr.id}`);
    expect(withActor.body.items[0].actor).toMatchObject({ id: hr.id, name: 'Hema HR', role: 'HR', active: true });
    const userRow = (await agent.get('/api/audit-logs?action=USER_CREATED')).body.items[0] as Item;
    expect(userRow.entity).toEqual({ type: 'User', id: hr.id, label: 'Hema HR' });
  });

  it('rejects bad parameters with VALIDATION_ERROR', async () => {
    const { agent } = await loginAs('ADMIN');
    for (const qs of [
      '?action=NOT_AN_ACTION',
      '?entity_type=Nope',
      '?entity_id=abc',
      '?from=2026-12-10T00:00:00Z&to=2026-12-01T00:00:00Z',
      '?from=2025-01-01T00:00:00Z&to=2026-12-01T00:00:00Z',
      '?limit=101',
      '?limit=0',
      '?actor_id=bob',
      '?cursor=%%%',
    ]) {
      const res = await agent.get(`/api/audit-logs${qs}`);
      expect(res.status, qs).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('returns filter options including inactive actors and the System-free user list', async () => {
    fixtures.createUser({ role: 'HR', name: 'Gone User', active: false });
    const { agent } = await loginAs('ADMIN');
    const res = await agent.get('/api/audit-logs/filters');
    expect(res.status).toBe(200);
    expect(res.body.actions).toContainEqual({ code: 'AUDIT_LOG_EXPORTED', label: 'Audit log exported' });
    expect(res.body.entity_types).toContain('Candidate');
    expect(res.body.actors.find((a: { name: string }) => a.name === 'Gone User')).toMatchObject({ active: false });
  });

  it('returns one entry by id with the actor email, or 404', async () => {
    const hr = fixtures.createUser({ role: 'HR' });
    const id = audit.log({ actorId: hr.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: 's', details: { signedUrl: 'x', note: 'keep', storage_key: 'k' } });
    const { agent } = await loginAs('ADMIN');
    const res = await agent.get(`/api/audit-logs/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.actor.email).toBe(hr.email);
    expect(res.body.details).toEqual({ note: 'keep' }); // file links / keys never shown
    expect((await agent.get(`/api/audit-logs/${randomUUID()}`)).status).toBe(404);
  });
});

describe('audit log keyset pagination (AC 11)', () => {
  it('pages 120 rows as 50/50/20 with no duplicates or gaps, even with inserts while paging', async () => {
    const admin = fixtures.createUser({ role: 'ADMIN' });
    const base = new Date(NOW).getTime() - 3_600_000;
    for (let i = 0; i < 120; i++) {
      clock.set(base + Math.floor(i / 3) * 1000); // 3 rows share each timestamp
      audit.log({ actorId: admin.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: `s-${i}` });
    }
    clock.set(NOW);
    const { agent } = await loginAs(admin);
    const seen: string[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    let first: { prev_cursor: string | null } | null = null;
    do {
      const res = await agent.get('/api/audit-logs').query({ action: 'SLOT_CREATED', limit: 50, ...(cursor ? { cursor } : {}) });
      expect(res.status).toBe(200);
      first ??= res.body;
      sizes.push(res.body.items.length);
      seen.push(...(res.body.items as Item[]).map((i) => i.entity.id));
      // New rows arriving mid-paging must not shift the pages.
      audit.log({ actorId: admin.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: `new-${sizes.length}` });
      cursor = res.body.next_cursor;
    } while (cursor);
    expect(sizes).toEqual([50, 50, 20]);
    expect(new Set(seen).size).toBe(120);
    expect(seen.every((s) => s.startsWith('s-'))).toBe(true);
    expect(first!.prev_cursor).toBeNull();
  });

  it('goes back with prev_cursor and rejects a cursor from another filter set', async () => {
    const admin = fixtures.createUser({ role: 'ADMIN' });
    for (let i = 0; i < 5; i++) {
      clock.set(new Date(NOW).getTime() - (10 - i) * 1000);
      audit.log({ actorId: admin.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: `s-${i}` });
    }
    clock.set(NOW);
    const { agent } = await loginAs(admin);
    const p1 = await agent.get('/api/audit-logs?action=SLOT_CREATED&limit=2');
    const p2 = await agent.get(`/api/audit-logs?action=SLOT_CREATED&limit=2&cursor=${p1.body.next_cursor}`);
    expect(p2.body.prev_cursor).toBeTruthy();
    const back = await agent.get(`/api/audit-logs?action=SLOT_CREATED&limit=2&cursor=${p2.body.prev_cursor}`);
    expect((back.body.items as Item[]).map((i) => i.id)).toEqual((p1.body.items as Item[]).map((i) => i.id));
    expect(back.body.prev_cursor).toBeNull();
    const mismatch = await agent.get(`/api/audit-logs?action=USER_CREATED&limit=2&cursor=${p1.body.next_cursor}`);
    expect(mismatch.status).toBe(400);
  });
});

describe('audit log CSV export (AC 13, 14)', () => {
  it('streams a BOM-prefixed CSV of the filtered rows with escaping, and audits the export', async () => {
    const admin = fixtures.createUser({ role: 'ADMIN' });
    const hr = fixtures.createUser({ role: 'HR', name: 'Zoë Ünicode' });
    audit.log({ actorId: hr.id, action: 'SLOT_CREATED', entityType: 'Slot', entityId: '=HYPERLINK("x")', details: { a: 1 } });
    audit.log({ actorId: hr.id, action: 'SLOT_CANCELLED', entityType: 'Slot', entityId: 's2' });
    audit.log({ actorId: admin.id, action: 'USER_CREATED', entityType: 'User', entityId: hr.id });
    const { agent } = await loginAs(admin);
    const list = await agent.get(`/api/audit-logs?actor_id=${hr.id}`);
    const res = await agent.get(`/api/audit-logs/export.csv?actor_id=${hr.id}`).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks).toString('utf8')));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv; charset=utf-8/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="audit-log_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv"/);
    const text = res.body as string;
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const rows = parseCsv(text.slice(1));
    expect(rows[0]).toEqual(['id', 'timestamp_utc', 'timestamp_local', 'actor_id', 'actor_name', 'actor_role', 'action', 'entity_type', 'entity_id', 'details_json']);
    const data = rows.slice(1);
    expect(data.map((r) => r[0])).toEqual((list.body.items as Item[]).map((i) => i.id));
    expect(data.find((r) => r[6] === 'SLOT_CREATED')![8]).toBe(`'=HYPERLINK("x")`);
    expect(data[0][4]).toBe('Zoë Ünicode');
    expect(data[0][2]).toBe('2026-12-14 10:30:00');

    const exported = audit.find({ action: 'AUDIT_LOG_EXPORTED' });
    expect(exported).toHaveLength(1);
    expect(exported[0]).toMatchObject({ actor_user_id: admin.id, entity_type: 'AuditLog' });
    expect(exported[0].details).toMatchObject({ row_count: 2, filters: { actor_id: hr.id } });
  });

  it('escapes formula-looking cells', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+x')).toBe("'+x");
    expect(csvCell('-x')).toBe("'-x");
    expect(csvCell('@x')).toBe("'@x");
    expect(csvCell('\tx')).toBe("'\tx");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell(null)).toBe('');
  });

  it('refuses an export of more than 50,000 rows with 422 and the count', async () => {
    const raw = getDb();
    raw.transaction(() => {
      for (let i = 0; i < 50_001; i++) {
        raw.run(
          `INSERT INTO audit_log (id, occurred_at, actor_type, action, entity_type, summary) VALUES (?, ?, 'SYSTEM', 'NOTIFICATION_SENT', 'Notification', 'x')`,
          [randomUUID(), NOW],
        );
      }
    });
    const { agent } = await loginAs('ADMIN');
    const res = await agent.get('/api/audit-logs/export.csv?action=NOTIFICATION_SENT');
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('EXPORT_TOO_LARGE');
    expect(res.body.error.details.count).toBe(50_001);
    expect(audit.find({ action: 'AUDIT_LOG_EXPORTED' })).toHaveLength(0);
  }, 60_000);
});

describe('audit log permissions and PII (spec 07 §8, D8, OQ-7)', () => {
  function candidateTrail() {
    const hr = fixtures.createUser({ role: 'HR' });
    const guard = fixtures.createUser({ role: 'SECURITY' });
    const c = fixtures.createCandidate({ createdBy: hr.id, name: 'Priya Secretname' });
    const { verificationId } = fixtures.recordVerification({ candidateId: c.id, guardId: guard.id, decision: 'REJECTED' });
    audit.log({
      actorId: guard.id,
      action: 'VERIFICATION_REJECTED',
      entityType: 'Verification',
      entityId: verificationId,
      candidateId: c.id,
      summary: 'Priya Secretname rejected at gate',
      details: { reason_code: 'FACE_MISMATCH', reason: 'Priya looked different', candidateName: 'Priya Secretname' },
    });
    return { c, verificationId };
  }

  it('ADMIN sees candidate rows without names, labels or free text', async () => {
    const { verificationId } = candidateTrail();
    const { agent } = await loginAs('ADMIN');
    const res = await agent.get('/api/audit-logs');
    expect(JSON.stringify(res.body)).not.toMatch(/Secretname|Priya/);
    const row = (res.body.items as Item[]).find((i) => i.action === 'VERIFICATION_REJECTED')!;
    expect(row.entity).toEqual({ type: 'Verification', id: verificationId, label: null });
    expect(row.details).toEqual({ reason_code: 'FACE_MISMATCH' });
    expect(row.summary).toBe('Gate verification rejected');
    const detail = await agent.get(`/api/audit-logs/${row.id}`);
    expect(JSON.stringify(detail.body)).not.toMatch(/Secretname|Priya/);
  });

  it('HR can read the log (with candidate labels) but cannot export', async () => {
    candidateTrail();
    const { agent } = await loginAs('HR');
    const res = await agent.get('/api/audit-logs?action=VERIFICATION_REJECTED');
    expect(res.status).toBe(200);
    expect(res.body.items[0].entity.label).toBe('Priya Secretname — gate verification');
    expect(res.body.items[0].details.reason).toBe('Priya looked different');
    expect((await agent.get('/api/audit-logs/filters')).status).toBe(200);
    expect((await agent.get(`/api/audit-logs/${res.body.items[0].id}`)).status).toBe(200);
    expect((await agent.get('/api/audit-logs/export.csv')).status).toBe(403);
  });

  it('the API is read-only: no write verbs exist', async () => {
    const id = audit.log({ action: 'RETENTION_PURGE_RUN', entityType: 'Job' });
    const { agent } = await loginAs('ADMIN');
    for (const verb of ['post', 'put', 'patch', 'delete'] as const) {
      const res = await agent[verb](`/api/audit-logs/${id}`).send({});
      expect(res.status, verb).toBe(404);
    }
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log WHERE id = ?', [id])!.n).toBe(1);
  });

  it.each(['INTERVIEWER', 'SECURITY'] as const)('%s gets 403 on every audit endpoint', async (role) => {
    const { agent } = await loginAs(role);
    for (const p of ['/api/audit-logs', '/api/audit-logs/filters', '/api/audit-logs/export.csv', `/api/audit-logs/${randomUUID()}`]) {
      expect((await agent.get(p)).status, p).toBe(403);
    }
  });

  it('anonymous gets 401', async () => {
    expect((await anonymous().get('/api/audit-logs')).status).toBe(401);
  });
});
