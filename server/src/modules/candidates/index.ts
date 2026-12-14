// Module: candidates (M3) — spec 03. Routes (relative to /api), all HR-only (D8: ADMIN gets 403):
//   GET    /consent-text/current                       → { version, text, sha256 }
//   GET    /candidates                                 → { items, page, pageSize, total }
//   POST   /candidates                  (multipart)    → 201 detail
//   GET    /candidates/:id                             → detail
//   PATCH  /candidates/:id                             → detail
//   PUT    /candidates/:id/photo        (multipart)    → detail
//   PUT    /candidates/:id/id-document  (multipart)    → detail
//   GET    /candidates/:id/files/:kind/url             → { url, expiresAt, contentType }   (kind = photo | id-document)
//   POST   /candidates/:id/consent/withdraw            → detail   (OQ-19)
//   GET    /slots/bookable                             → [{ slotId, interviewer, start, end }]
//   POST   /candidates/:id/rounds                      → 201 round   (Idempotency-Key header supported)
//   POST   /rounds/:roundId/reschedule                 → round
//   POST   /rounds/:roundId/cancel                     → round
import type { Request, Router } from 'express';
import {
  currentUser,
  getConsentText,
  noStore,
  requirePermission,
  upload,
  validate,
  z,
  zs,
  CANDIDATE_STATES,
  type ServerModule,
} from '../../core';
import { setRoundCascadeCanceller } from '../slots/service';
import { createCandidate, fileUrl, listCandidates, replaceFile, updateCandidate, withdrawConsent, type UploadedFile } from './candidates';
import { candidateDetail, finishProfile, IdTypeSchema, parseConsent, ProfileSchema, readVersion, requireCandidate } from './common';
import { bookRound, cancelRound, listBookable, rescheduleRound } from './service';

const MANAGE = 'candidates.manage' as const;
const SCHEDULE = 'rounds.schedule' as const;

const fileFields = upload.fields([
  { name: 'photo', maxCount: 1 },
  { name: 'idDocument', maxCount: 1 },
]);

function pickFile(req: Request, field: string): UploadedFile | undefined {
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  return files?.[field]?.[0];
}

const boolish = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0', 'on'])])
  .optional()
  .transform((v) => v === true || v === 'true' || v === '1' || v === 'on');

const CreateBody = ProfileSchema.extend({ confirmDuplicate: boolish });
const PatchBody = ProfileSchema.partial().extend({ confirmDuplicate: boolish, version: z.unknown().optional() });

const arrayish = <T extends z.ZodType>(item: T) =>
  z
    .union([item, z.array(item)])
    .optional()
    .transform((v) => (v === undefined ? undefined : Array.isArray(v) ? v : [v]));

const ListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  status: arrayish(z.enum(CANDIDATE_STATES)),
  position: z.string().trim().max(100).optional(),
  roundDateFrom: zs.date().optional(),
  roundDateTo: zs.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  sort: z.enum(['nextRound', 'name', 'createdAt']).default('nextRound'),
});

const BookableQuery = z.object({
  from: zs.isoDateTime().optional(),
  to: zs.isoDateTime().optional(),
  interviewerId: zs.id().optional(),
  candidateId: zs.id().optional(),
  roundId: zs.id().optional(),
});

const BookBody = z.object({ slotId: zs.id() });
const RescheduleBody = z.object({ newSlotId: zs.id(), reason: z.string().trim().max(500).optional().nullable() });
const CancelBody = z.object({ reason: z.string().trim().min(3).max(500) });
const WithdrawBody = z.object({ reason: z.string().trim().min(3).max(500) });
const ReplaceIdBody = z.object({ idDocumentType: IdTypeSchema.optional(), idDocumentTypeOther: z.string().trim().max(50).optional().nullable() });

const idParam = (req: Request, name = 'id') => validate(zs.id(), req.params[name], { code: 'NOT_FOUND', status: 404 });

export const module: ServerModule = {
  name: 'candidates',
  register(router: Router) {
    // M2's cascade cancel of a BOOKED slot goes through our cancelRound (events + audit stay consistent).
    setRoundCascadeCanceller((roundId, reason, actorUserId) => {
      cancelRound(roundId, reason, actorUserId, { code: 'SLOT_CASCADE', keepSlot: true });
    });

    router.get('/consent-text/current', requirePermission(MANAGE), (req, res) => {
      const idType = typeof req.query.idType === 'string' ? req.query.idType.replace(/_/g, ' ').slice(0, 60) : undefined;
      const t = getConsentText(undefined, { idType });
      res.json({ version: t.version, text: t.text, sha256: t.sha256 });
    });

    // Bookable slots (registered before the slots module so the literal path wins over /slots/:id).
    router.get('/slots/bookable', requirePermission(SCHEDULE), (req, res) => {
      const q = validate(BookableQuery, req.query);
      res.json(listBookable(q));
    });

    router.get('/candidates', requirePermission(MANAGE), (req, res) => {
      const q = validate(ListQuery, req.query);
      noStore(res);
      res.json(listCandidates(q));
    });

    router.post('/candidates', requirePermission(MANAGE), fileFields, (req, res) => {
      const user = currentUser(req);
      const consent = parseConsent(req.body?.consent);
      const body = finishProfile(validate(CreateBody, req.body ?? {}));
      const detail = createCandidate(
        { ...body, consent, photo: pickFile(req, 'photo'), idDocument: pickFile(req, 'idDocument') },
        user,
        req,
      );
      noStore(res);
      res.status(201).json(detail);
    });

    router.get('/candidates/:id', requirePermission(MANAGE), (req, res) => {
      noStore(res);
      res.json(candidateDetail(idParam(req)));
    });

    router.patch('/candidates/:id', requirePermission(MANAGE), (req, res) => {
      const id = idParam(req);
      const body = finishProfile(validate(PatchBody, req.body ?? {}));
      const version = readVersion(body.version, req.get('if-match'));
      const { version: _v, ...rest } = body;
      noStore(res);
      res.json(updateCandidate(id, { ...rest, version }, currentUser(req), req));
    });

    router.put('/candidates/:id/photo', requirePermission(MANAGE), fileFields, (req, res) => {
      const id = idParam(req);
      requireCandidate(id);
      const consent = parseConsent(req.body?.consent);
      const version = readVersion(req.body?.version, req.get('if-match'));
      noStore(res);
      res.json(replaceFile(id, 'photo', { file: pickFile(req, 'photo'), consent, version }, currentUser(req), req));
    });

    router.put('/candidates/:id/id-document', requirePermission(MANAGE), fileFields, (req, res) => {
      const id = idParam(req);
      requireCandidate(id);
      const consent = parseConsent(req.body?.consent);
      const version = readVersion(req.body?.version, req.get('if-match'));
      const b = validate(ReplaceIdBody, req.body ?? {});
      noStore(res);
      res.json(
        replaceFile(
          id,
          'idDocument',
          { file: pickFile(req, 'idDocument'), consent, version, idDocumentType: b.idDocumentType, idDocumentTypeOther: b.idDocumentTypeOther },
          currentUser(req),
          req,
        ),
      );
    });

    router.get('/candidates/:id/files/:kind/url', requirePermission(MANAGE), (req, res) => {
      const id = idParam(req);
      const kind = validate(z.enum(['photo', 'id-document']), req.params.kind, { status: 404, code: 'NOT_FOUND' });
      noStore(res);
      res.json(fileUrl(id, kind, currentUser(req), req));
    });

    router.post('/candidates/:id/consent/withdraw', requirePermission(MANAGE), (req, res) => {
      const id = idParam(req);
      const b = validate(WithdrawBody, req.body ?? {});
      noStore(res);
      res.json(withdrawConsent(id, b, currentUser(req), req));
    });

    router.post('/candidates/:id/rounds', requirePermission(SCHEDULE), (req, res) => {
      const id = idParam(req);
      const b = validate(BookBody, req.body ?? {});
      const key = req.get('idempotency-key')?.trim().slice(0, 128) || undefined;
      const { round, replayed } = bookRound(id, b.slotId, currentUser(req).id, { req, idempotencyKey: key });
      if (replayed) res.setHeader('Idempotent-Replayed', 'true');
      res.status(201).json(round);
    });

    router.post('/rounds/:roundId/reschedule', requirePermission(SCHEDULE), (req, res) => {
      const roundId = idParam(req, 'roundId');
      const b = validate(RescheduleBody, req.body ?? {});
      res.json(rescheduleRound(roundId, b.newSlotId, currentUser(req).id, { req, reason: b.reason }));
    });

    router.post('/rounds/:roundId/cancel', requirePermission(SCHEDULE), (req, res) => {
      const roundId = idParam(req, 'roundId');
      const b = validate(CancelBody, req.body ?? {});
      res.json(cancelRound(roundId, b.reason, currentUser(req).id, { req }));
    });
  },
};
