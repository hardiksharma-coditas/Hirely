// Module: security (M5 — security desk). Spec: specs/05-security-desk.md.
//
//   GET  /api/security/candidates/today?q=&state=          T5.1
//   GET  /api/security/candidates/:candidateId/verify-context   T5.2
//   POST /api/security/candidates/:candidateId/verifications    T5.3 / T5.4 (multipart, Idempotency-Key)
//   GET  /api/security/visits?view=on-campus|done-still-on-campus   T5.5 / T5.6
//   POST /api/security/visits/:visitId/checkout             T5.7
import type { Router } from 'express';
import type { ServerModule } from '../../core/types';
import {
  ApiError,
  CANDIDATE_STATES,
  REJECTION_REASON_CODES,
  VERIFICATION_DECISIONS,
  currentUser,
  noStore,
  requirePermission,
  upload,
  validate,
  z,
  zs,
} from '../../core';
import { checkOut, listVisits, searchToday, submitVerification, verifyContext } from './service';

const SearchQuery = z.object({
  q: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v === '' ? undefined : v))
    .refine((v) => v === undefined || v.length >= 2, 'Search needs at least 2 characters'),
  state: z.enum(CANDIDATE_STATES).optional(),
});

const VerificationBody = z
  .object({
    decision: z.enum(VERIFICATION_DECISIONS),
    reasonCode: z
      .enum(REJECTION_REASON_CODES)
      .optional()
      .or(z.literal('').transform(() => undefined)),
    reason: z
      .string()
      .trim()
      .max(500, 'At most 500 characters')
      .optional()
      .transform((v) => (v === '' ? undefined : v))
      .refine((v) => v === undefined || v.length >= 5, 'At least 5 characters'),
    acknowledgePriorRejection: zs.boolString().optional(),
  })
  .superRefine((b, ctx) => {
    if (b.decision === 'REJECTED' && !b.reasonCode) ctx.addIssue({ code: 'custom', path: ['reasonCode'], message: 'A reason code is required to reject' });
    if (b.decision === 'REJECTED' && b.reasonCode === 'OTHER' && !b.reason) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: 'Describe the reason (5–500 characters)' });
    }
  });

const VisitsQuery = z.object({ view: z.enum(['on-campus', 'done-still-on-campus']).default('on-campus') });

const CheckoutBody = z.object({
  confirmEarly: z.boolean().optional(),
  note: z.string().max(500, 'At most 500 characters').nullable().optional(),
});

const IDEMPOTENCY_RE = /^[\w-]{8,100}$/;

type UploadedFiles = Record<string, Express.Multer.File[] | undefined>;

export const module: ServerModule = {
  name: 'security',
  register(router: Router) {
    router.get('/security/candidates/today', requirePermission('security.search'), (req, res) => {
      const q = validate(SearchQuery, req.query);
      noStore(res);
      res.json(searchToday(currentUser(req), q.q, q.state));
    });

    router.get('/security/candidates/:candidateId/verify-context', requirePermission('security.verify'), (req, res) => {
      noStore(res);
      res.json(verifyContext(currentUser(req), String(req.params.candidateId), req));
    });

    router.post(
      '/security/candidates/:candidateId/verifications',
      requirePermission('security.verify'),
      upload.fields([
        { name: 'livePhoto', maxCount: 1 },
        { name: 'idPhoto', maxCount: 1 },
      ]),
      (req, res) => {
        const user = currentUser(req);
        const key = req.get('idempotency-key') ?? '';
        if (!IDEMPOTENCY_RE.test(key)) {
          throw ApiError.badRequest('VALIDATION_ERROR', { fields: [{ path: 'Idempotency-Key', message: 'Header is required' }] }, 'Idempotency-Key header is required.');
        }
        const body = validate(VerificationBody, req.body ?? {});
        const files = (req.files ?? {}) as UploadedFiles;
        const livePhoto = files.livePhoto?.[0];
        const idPhoto = files.idPhoto?.[0];
        const fieldErrors: Array<{ path: string; message: string }> = [];
        if (!livePhoto) fieldErrors.push({ path: 'livePhoto', message: 'A live photo is required' });
        const idRequired = body.decision === 'APPROVED' || body.reasonCode !== 'NO_ID_PRESENTED';
        if (idRequired && !idPhoto) fieldErrors.push({ path: 'idPhoto', message: 'A photo of the ID is required' });
        if (fieldErrors.length) throw ApiError.badRequest('VALIDATION_ERROR', { fields: fieldErrors });

        const result = submitVerification(
          user,
          {
            candidateId: String(req.params.candidateId),
            idempotencyKey: key,
            decision: body.decision,
            reasonCode: body.decision === 'REJECTED' ? body.reasonCode : undefined,
            reason: body.reason,
            acknowledgePriorRejection: body.acknowledgePriorRejection,
            livePhoto: livePhoto!.buffer,
            idPhoto: idPhoto?.buffer,
          },
          req,
        );
        noStore(res);
        res.status(201).json(result.body);
      },
    );

    router.get('/security/visits', requirePermission('campus.lists'), (req, res) => {
      const q = validate(VisitsQuery, req.query);
      noStore(res);
      res.json(listVisits(currentUser(req), q.view));
    });

    router.post('/security/visits/:visitId/checkout', requirePermission('campus.checkout'), (req, res) => {
      const body = validate(CheckoutBody, req.body ?? {});
      noStore(res);
      res.json(checkOut(currentUser(req), String(req.params.visitId), body, req));
    });
  },
};
