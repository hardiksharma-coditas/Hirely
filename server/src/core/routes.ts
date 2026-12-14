// Core HTTP routes (owned by M0). Module routes are registered via server/src/modules/registry.ts.
//   GET  /api/health
//   GET  /api/auth/me                  → { user, permissions, mustChangePassword, csrfToken, landingPath, config }
//   POST /api/files                    (multipart: file, kind, candidateId?) upload one file (unattached)
//   GET  /api/files/:id/link           → { url, expiresAt, contentType } short-lived signed link
//   GET  /api/files/:token             → decrypted bytes (signed token; no-store; inline)
//   GET  /api/dev/clock, POST /api/dev/clock { advanceDays?, advanceMinutes?, reset? }  (non-production only)
import { Router } from 'express';
import { LANDING_PATHS, FILE_KINDS } from '../../../shared/enums';
import { permissionsForRole } from '../../../shared/permissions';
import { audit } from './audit';
import { csrfTokenFor, requireAuth, requirePermission } from './auth';
import { clock } from './clock';
import { config } from './config';
import { db } from './db';
import { ApiError } from './errors';
import { noStore } from './http';
import { getSettings } from './settings';
import { storage } from './storage';
import { upload } from './upload';
import { validate, z, zs } from './validation';

export function coreRouter(): Router {
  const r = Router();

  r.get('/health', (_req, res) => {
    res.json({ ok: true, time: clock.nowIso() });
  });

  r.get('/auth/me', requireAuth({ allowPasswordChange: true }), (req, res) => {
    const u = req.user!;
    const s = getSettings();
    noStore(res);
    res.json({
      user: { id: u.id, name: u.name, email: u.email, role: u.role },
      permissions: permissionsForRole(u.role),
      mustChangePassword: u.mustChangePassword,
      csrfToken: csrfTokenFor(req.authSession!.id),
      landingPath: LANDING_PATHS[u.role],
      config: { campusTimezone: s.campusTimezone, campusName: s.campusName, serverTime: clock.nowIso() },
    });
  });

  const UploadBody = z.object({ kind: z.enum(FILE_KINDS), candidateId: zs.id().optional() });
  r.post('/files', requirePermission('files.upload.registered', 'files.upload.gate'), upload.single('file'), (req, res) => {
    const body = validate(UploadBody, req.body);
    const user = req.user!;
    const needed = body.kind.startsWith('GATE_') ? 'SECURITY' : 'HR';
    if (user.role !== needed) throw ApiError.forbidden();
    if (!req.file) throw ApiError.badRequest('VALIDATION_ERROR', { field: 'file' }, 'File is required');
    if (body.candidateId && !db.get('SELECT 1 FROM candidates WHERE id = ?', [body.candidateId])) {
      throw ApiError.notFound('CANDIDATE_NOT_FOUND');
    }
    const f = storage.save({ kind: body.kind, data: req.file.buffer, uploadedBy: user.id, candidateId: body.candidateId, req });
    res.status(201).json({ id: f.id, kind: f.kind, contentType: f.content_type, sizeBytes: f.size_bytes, uploadedAt: f.uploaded_at });
  });

  r.get('/files/:id/link', requireAuth(), (req, res) => {
    noStore(res);
    res.json(storage.issueSignedUrl(String(req.params.id), req.user!, { req }));
  });

  r.get('/files/:token', (req, res) => {
    const fileId = storage.verifyToken(String(req.params.token));
    const { data, contentType } = storage.read(fileId);
    noStore(res);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(data);
  });

  if (config.enableDevEndpoints) {
    r.get('/dev/clock', requirePermission('dev.tools'), (_req, res) => {
      res.json({ now: clock.nowIso(), offsetMs: clock.offset() });
    });
    const ClockBody = z.object({
      advanceDays: z.number().optional(),
      advanceMinutes: z.number().optional(),
      reset: z.boolean().optional(),
    });
    r.post('/dev/clock', requirePermission('dev.tools'), (req, res) => {
      const b = validate(ClockBody, req.body ?? {});
      if (b.reset) clock.reset();
      if (b.advanceDays) clock.advanceDays(b.advanceDays);
      if (b.advanceMinutes) clock.advanceMinutes(b.advanceMinutes);
      audit.log({ action: 'DEV_CLOCK_CHANGED', entityType: 'Job', details: { ...b, offsetMs: clock.offset() } }, req);
      res.json({ now: clock.nowIso(), offsetMs: clock.offset() });
    });
  }

  return r;
}
