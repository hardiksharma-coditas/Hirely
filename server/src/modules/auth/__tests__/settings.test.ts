import { describe, expect, it } from 'vitest';
import { audit, db, getSettings } from '../../../core';
import { loginAs, setupTestDb } from '../../../core/testing';

setupTestDb();

const valid = {
  overstayThresholdMinutes: 30,
  retentionDays: 7,
  emailSenderAddress: 'Campus@Example.com',
  emailSenderName: 'Campus Desk',
};

describe('admin settings (AC 13)', () => {
  it('GET returns defaults on a fresh install', async () => {
    const admin = await loginAs('ADMIN');
    const res = await admin.agent.get('/api/admin/settings');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      overstayThresholdMinutes: 15,
      retentionDays: 15,
      emailSenderAddress: null,
      emailSenderName: 'Campus Interviews',
      overstayEmailEnabled: false,
      securityAlertEmail: null,
      updatedBy: null,
    });
    expect(res.body.updatedAt).toBeTruthy();
  });

  it('PUT with out-of-range values returns 422 with field errors and changes nothing', async () => {
    const admin = await loginAs('ADMIN');
    const res = await admin.agent.put('/api/admin/settings').send({
      overstayThresholdMinutes: 0,
      retentionDays: 91,
      emailSenderAddress: 'not-an-email',
      emailSenderName: '',
    });
    expect(res.status).toBe(422);
    const paths = res.body.error.details.fields.map((f: { path: string }) => f.path).sort();
    expect(paths).toEqual(['emailSenderAddress', 'emailSenderName', 'overstayThresholdMinutes', 'retentionDays']);
    expect((await admin.agent.put('/api/admin/settings').send({ ...valid, overstayThresholdMinutes: 241 })).status).toBe(422);
    expect((await admin.agent.put('/api/admin/settings').send({ ...valid, retentionDays: 2.5 })).status).toBe(422);
    expect(getSettings().overstayThresholdMinutes).toBe(15);
  });

  it('valid PUT persists, is audited with old → new, and core getSettings() sees it at once', async () => {
    const admin = await loginAs('ADMIN');
    const res = await admin.agent.put('/api/admin/settings').send({ ...valid, overstayEmailEnabled: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      overstayThresholdMinutes: 30,
      retentionDays: 7,
      emailSenderAddress: 'campus@example.com',
      emailSenderName: 'Campus Desk',
      overstayEmailEnabled: true,
      updatedBy: { id: admin.user.id, name: admin.user.name },
    });
    const s = getSettings();
    expect(s).toMatchObject({ overstayThresholdMinutes: 30, retentionDays: 7, emailSenderAddress: 'campus@example.com', overstayEmailEnabled: true });
    const a = audit.find({ action: 'SETTINGS_UPDATED' });
    expect(a).toHaveLength(1);
    expect(a[0].details).toEqual({
      changes: {
        overstayThresholdMinutes: { from: 15, to: 30 },
        retentionDays: { from: 15, to: 7 },
        emailSenderAddress: { from: null, to: 'campus@example.com' },
        emailSenderName: { from: 'Campus Interviews', to: 'Campus Desk' },
        overstayEmailEnabled: { from: false, to: true },
      },
    });
    // No-op save writes no audit row.
    await admin.agent.put('/api/admin/settings').send({ ...valid, overstayEmailEnabled: true });
    expect(audit.find({ action: 'SETTINGS_UPDATED' })).toHaveLength(1);
  });

  it('allows an empty sender address only before one was ever set', async () => {
    const admin = await loginAs('ADMIN');
    expect((await admin.agent.put('/api/admin/settings').send({ ...valid, emailSenderAddress: null })).status).toBe(200);
    expect((await admin.agent.put('/api/admin/settings').send(valid)).status).toBe(200);
    const res = await admin.agent.put('/api/admin/settings').send({ ...valid, emailSenderAddress: '' });
    expect(res.status).toBe(422);
    expect(res.body.error.details.fields[0].path).toBe('emailSenderAddress');
    expect(db.get<{ e: string }>('SELECT email_sender_address AS e FROM settings')!.e).toBe('campus@example.com');
  });

  it('is ADMIN only', async () => {
    for (const role of ['HR', 'INTERVIEWER', 'SECURITY'] as const) {
      const u = await loginAs(role);
      expect((await u.agent.get('/api/admin/settings')).status).toBe(403);
      expect((await u.agent.put('/api/admin/settings').send(valid)).status).toBe(403);
    }
  });
});
