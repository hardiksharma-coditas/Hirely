// HTTP routes (relative to /api):
//   GET  /alerts?status=open|all&unacknowledged=true&since=ISO&limit=N   SECURITY (own audience), ADMIN (all) → AlertDto[]
//   GET  /alerts/count                                                   SECURITY, ADMIN → { count, serverTime }
//   POST /alerts/:id/ack   (alias POST /alerts/:id/acknowledge)          SECURITY → AlertDto (idempotent, audited)
//   GET  /admin/jobs                                                     ADMIN → { runs, notifications, events } (no PII)
//   POST /admin/jobs/:name/run   name = overstay|purge|dispatcher|sender ADMIN, dev endpoints only (or ENABLE_JOB_ENDPOINTS=true)
//   GET  /notifications/outbox, GET /notifications/outbox/:id            HR, dev endpoints only — rendered email preview

import type { Request, Response, Router } from 'express';
import { config, db, decryptField, getSettings, noStore, parseJson, requirePermission, validate, z, zs, ApiError, clock } from '../../core';
import { acknowledgeAlert, countOpenAlerts, listAlerts } from './alerts';
import { buildIcs } from './email/ics';
import { renderTemplate, type TemplateVars } from './email/templates';
import { runEventDispatcher, runSenderJob } from './jobs/dispatcher';
import { runOverstayCheck } from './jobs/overstay';
import { runRetentionPurge } from './jobs/purge';
import { recentRuns } from './jobs/runner';
import type { NotificationAttachments, NotificationRow } from './outbox';

const ListQuery = z.object({
  status: z.enum(['open', 'all']).optional(),
  unacknowledged: zs.boolString().optional(),
  audience: z.string().optional(),
  since: zs.isoDateTime().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

function jobEndpointsEnabled(): boolean {
  const v = process.env.ENABLE_JOB_ENDPOINTS;
  if (v !== undefined && v !== '') return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
  return config.enableDevEndpoints;
}

export function registerRoutes(router: Router): void {
  // ───────── alerts ─────────
  router.get('/alerts', requirePermission('alerts.security', 'alerts.read.all'), (req, res) => {
    const q = validate(ListQuery, req.query);
    const status = q.status ?? (q.unacknowledged === false ? 'all' : 'open');
    noStore(res);
    res.json(listAlerts(req.user!, { status, since: q.since, limit: q.limit }));
  });

  router.get('/alerts/count', requirePermission('alerts.security', 'alerts.read.all'), (req, res) => {
    noStore(res);
    res.json({ count: countOpenAlerts(req.user!), serverTime: clock.nowIso() });
  });

  const ack = requirePermission('alerts.security');
  const ackHandler = (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!zs.id().safeParse(id).success) throw ApiError.notFound('ALERT_NOT_FOUND');
    res.json(acknowledgeAlert(req.user!, id, req));
  };
  router.post('/alerts/:id/ack', ack, ackHandler);
  router.post('/alerts/:id/acknowledge', ack, ackHandler);

  // ───────── jobs (ADMIN) ─────────
  router.get('/admin/jobs', requirePermission('jobs.run'), (_req, res) => {
    noStore(res);
    const notifications = db.all<{ status: string; n: number }>(`SELECT status, COUNT(*) AS n FROM notifications GROUP BY status`);
    const evts = db.all<{ status: string; n: number }>(`SELECT status, COUNT(*) AS n FROM domain_events GROUP BY status`);
    res.json({
      serverTime: clock.nowIso(),
      runEndpointEnabled: jobEndpointsEnabled(),
      runs: recentRuns(50),
      notifications: Object.fromEntries(notifications.map((r) => [r.status, r.n])),
      events: Object.fromEntries(evts.map((r) => [r.status, r.n])),
    });
  });

  router.post('/admin/jobs/:name/run', requirePermission('jobs.run'), async (req, res) => {
    if (!jobEndpointsEnabled()) throw ApiError.notFound();
    const name = String(req.params.name);
    const now = clock.now();
    let result;
    switch (name) {
      case 'overstay':
        result = await runOverstayCheck(now);
        break;
      case 'purge':
        result = await runRetentionPurge(now);
        break;
      case 'dispatcher':
        result = await runEventDispatcher(now);
        break;
      case 'sender':
        result = await runSenderJob(now);
        break;
      default:
        throw ApiError.notFound('JOB_NOT_FOUND');
    }
    res.json({ job: name, ...result });
  });

  // ───────── dev email outbox preview (HR) ─────────
  if (config.enableDevEndpoints) {
    router.get('/notifications/outbox', requirePermission('candidates.manage'), (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 100) || 100));
      const rows = db.all<NotificationRow>(`SELECT * FROM notifications WHERE channel = 'EMAIL' ORDER BY created_at DESC, rowid DESC LIMIT ?`, [limit]);
      const senderName = getSettings().emailSenderName;
      noStore(res);
      res.json(
        rows.map((r) => {
          const vars = parseJson<TemplateVars>(r.variables, {});
          const att = parseJson<NotificationAttachments | null>(r.attachments, null);
          return {
            id: r.id,
            templateKey: r.template_key,
            recipient: decryptField(r.recipient_email_enc),
            recipientRole: r.recipient_role,
            subject: renderTemplate(r.template_key, vars, { senderName }).subject,
            status: r.status,
            attempts: r.attempts,
            lastError: r.last_error,
            hasIcs: !!att?.ics,
            icsMethod: att?.ics?.method ?? null,
            createdAt: r.created_at,
            sentAt: r.sent_at,
            nextAttemptAt: r.next_attempt_at,
          };
        }),
      );
    });

    router.get('/notifications/outbox/:id', requirePermission('candidates.manage'), (req, res) => {
      const r = db.get<NotificationRow>('SELECT * FROM notifications WHERE id = ?', [String(req.params.id)]);
      if (!r) throw ApiError.notFound();
      const s = getSettings();
      const vars = parseJson<TemplateVars>(r.variables, {});
      const att = parseJson<NotificationAttachments | null>(r.attachments, null);
      const rendered = renderTemplate(r.template_key, vars, { senderName: s.emailSenderName });
      const recipient = decryptField(r.recipient_email_enc) ?? '';
      let ics: string | null = null;
      if (att?.ics) {
        const { attendeeName, ...spec } = att.ics;
        ics = buildIcs(spec, {
          organizer: { address: s.emailSenderAddress || 'no-reply@localhost', name: s.emailSenderName },
          attendee: { address: recipient, name: attendeeName },
          now: clock.now(),
        });
      }
      noStore(res);
      res.json({ id: r.id, templateKey: r.template_key, recipient, status: r.status, subject: rendered.subject, text: rendered.text, ics });
    });
  }
}
