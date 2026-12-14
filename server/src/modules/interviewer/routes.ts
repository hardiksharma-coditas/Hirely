// M4 routes (relative to /api):
//   GET   /interviewer/rounds?scope=upcoming|needs_outcome|past&from&to&page&pageSize   (T4.1)
//   GET   /interviewer/candidates/:candidateId                                         (T4.2, D9)
//   POST  /rounds/:roundId/complete      { result, feedback, version }                  (T4.3)
//   POST  /rounds/:roundId/no-show       { note, version }                              (T4.4)
//   PATCH /rounds/:roundId/outcome       { status, result, feedback, note?, correctionReason, version }  (correction)
//   POST  /rounds/:roundId/outcome-override  same body — HR only, ignores the window (OQ-15)
import type { RequestHandler, Router } from 'express';
import { ApiError, noStore, requirePermission, validate, z, zs, type PermissionKey } from '../../core';
import { completeRound, correctOutcome, getCandidateForInterviewer, listMyRounds, markNoShow } from './service';

/** requirePermission, but the spec's 403 code is FORBIDDEN_ROLE. */
function guard(...keys: PermissionKey[]): RequestHandler {
  const inner = requirePermission(...keys);
  return (req, res, next) =>
    inner(req, res, (err?: unknown) => {
      if (err instanceof ApiError && err.code === 'FORBIDDEN') return next(new ApiError(403, 'FORBIDDEN_ROLE', err.details, 'Only the interviewer can do this.'));
      next(err as Error | undefined);
    });
}

const V422 = { status: 422 } as const;

const optionalText = (max: number) =>
  z
    .union([z.string().max(max), z.null()])
    .optional()
    .transform((v) => {
      if (v === undefined || v === null) return null;
      const t = v.trim();
      return t === '' ? null : t;
    });

const Result = z.enum(['PASS', 'FAIL', 'HOLD']);

const ListQuery = z.object({
  scope: z.enum(['upcoming', 'needs_outcome', 'past']).default('upcoming'),
  from: zs.date().optional(),
  to: zs.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

// OQ-5: the result is mandatory on COMPLETED.
const CompleteBody = z.object({ result: Result, feedback: optionalText(5000), version: zs.version() });
const NoShowBody = z.object({ note: optionalText(1000), version: zs.version() });
const CorrectBody = z
  .object({
    status: z.enum(['COMPLETED', 'NO_SHOW']),
    result: Result.nullable().optional().transform((v) => v ?? null),
    feedback: optionalText(5000),
    note: z.union([z.string().max(1000), z.null()]).optional(),
    correctionReason: z.string().trim().min(5).max(500),
    version: zs.version(),
  })
  .superRefine((b, ctx) => {
    if (b.status === 'NO_SHOW' && b.result !== null) ctx.addIssue({ code: 'custom', path: ['result'], message: 'No result with NO_SHOW' });
    if (b.status === 'COMPLETED' && b.result === null) ctx.addIssue({ code: 'custom', path: ['result'], message: 'Result is required' });
  });

function correctionInput(raw: unknown) {
  const b = validate(CorrectBody, raw ?? {}, V422);
  const note = b.note === undefined ? undefined : b.note === null || b.note.trim() === '' ? null : b.note.trim();
  return { ...b, note };
}

export function registerRoutes(router: Router): void {
  router.get('/interviewer/rounds', guard('rounds.complete'), (req, res) => {
    const q = validate(ListQuery, req.query, V422);
    if (q.from && q.to && q.from > q.to) throw new ApiError(422, 'VALIDATION_ERROR', { fields: [{ path: 'to', message: 'to must be on or after from' }] });
    noStore(res);
    res.json(listMyRounds(req.user!, q));
  });

  router.get('/interviewer/candidates/:candidateId', guard('candidates.read.assigned'), (req, res) => {
    noStore(res);
    res.json(getCandidateForInterviewer(req.user!, String(req.params.candidateId), req));
  });

  router.post('/rounds/:roundId/complete', guard('rounds.complete'), (req, res) => {
    const body = validate(CompleteBody, req.body ?? {}, V422);
    res.json(completeRound(req.user!, String(req.params.roundId), body, req));
  });

  router.post('/rounds/:roundId/no-show', guard('rounds.complete'), (req, res) => {
    const body = validate(NoShowBody, req.body ?? {}, V422);
    res.json(markNoShow(req.user!, String(req.params.roundId), body, req));
  });

  router.patch('/rounds/:roundId/outcome', guard('rounds.complete'), (req, res) => {
    res.json(correctOutcome(req.user!, String(req.params.roundId), correctionInput(req.body), { override: false, req }));
  });

  // OQ-15 recommendation: HR may correct an outcome after the interviewer's window (always audited with override=true).
  router.post('/rounds/:roundId/outcome-override', guard('rounds.schedule'), (req, res) => {
    res.json(correctOutcome(req.user!, String(req.params.roundId), correctionInput(req.body), { override: true, req }));
  });
}
