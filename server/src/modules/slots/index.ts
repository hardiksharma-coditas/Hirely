// Module: slots (M2) — interviewer availability. Spec: specs/02-availability-slots.md.
// Routes (relative to /api). GET /api/slots/bookable is owned by M3 (registered before this module).
//   GET    /slots                 list (filters, pagination)
//   GET    /slots/interviewers    interviewer options for filters / create dialog
//   GET    /slots/:id             one slot
//   POST   /slots                 create
//   POST   /slots/batch           create 1–50 (all-or-nothing)
//   PATCH  /slots/:id             edit times / notes (optimistic version)
//   POST   /slots/:id/cancel      cancel (HR cascade=true for BOOKED)
// Internal reservation interface for M3/M1: ./service.ts.
import type { Request, Router } from 'express';
import { ApiError, currentUser, isUuid, requirePermission, validate, z, zs } from '../../core';
import { SLOT_STATUSES } from '../../core';
import type { ServerModule } from '../../core/types';
import { MAX_BATCH, cancelSlot, createSlot, createSlotsBatch, listInterviewers, listSlots, loadScopedSlot, loadSlotDto, updateSlot } from './crud';

const notes = z.string().max(500).nullable().optional();
const slotItem = z.object({ start: zs.isoDateTime(), end: zs.isoDateTime(), notes });

const CreateSchema = z.object({ interviewerId: z.string().min(1).optional() }).extend(slotItem.shape);
const BatchSchema = z.object({ interviewerId: z.string().min(1).optional(), slots: z.array(slotItem).min(1).max(MAX_BATCH) });
const PatchSchema = z.object({ version: zs.version(), start: zs.isoDateTime().optional(), end: zs.isoDateTime().optional(), notes });
const CancelSchema = z.object({ version: zs.version(), reason: zs.text(500), cascade: z.boolean().optional() });

const arr = <T extends z.ZodType>(item: T) =>
  z
    .union([item, z.array(item)])
    .optional()
    .transform((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]) as z.infer<T>[]);
const dateOrDateTime = z.union([zs.date(), zs.isoDateTime()]);

const ListSchema = z.object({
  interviewerId: arr(z.string().min(1)),
  from: dateOrDateTime.optional(),
  to: dateOrDateTime.optional(),
  status: arr(z.enum(SLOT_STATUSES)),
  bookableOnly: zs.boolString().optional().default(false),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  sort: z.enum(['start', '-start']).default('start'),
});

function slotId(req: Request): string {
  const id = String(req.params.id);
  if (!isUuid(id)) throw ApiError.notFound('SLOT_NOT_FOUND', { slotId: id }, 'Slot not found.');
  return id;
}

export const module: ServerModule = {
  name: 'slots',
  register(router: Router) {
    router.get('/slots', requirePermission('slots.read'), (req, res) => {
      const q = validate(ListSchema, req.query);
      res.json(
        listSlots(currentUser(req), {
          interviewerIds: q.interviewerId,
          from: q.from,
          to: q.to,
          statuses: q.status,
          bookableOnly: q.bookableOnly,
          page: q.page,
          pageSize: q.pageSize,
          sort: q.sort,
        }),
      );
    });

    router.get('/slots/interviewers', requirePermission('slots.read'), (req, res) => {
      const includeInactive = req.query.includeInactive === 'true';
      res.json({ items: listInterviewers(currentUser(req), includeInactive) });
    });

    router.post('/slots/batch', requirePermission('slots.manage'), (req, res) => {
      const body = validate(BatchSchema, req.body);
      res.status(201).json({ items: createSlotsBatch(currentUser(req), body) });
    });

    router.post('/slots', requirePermission('slots.manage'), (req, res) => {
      const body = validate(CreateSchema, req.body);
      res.status(201).json(createSlot(currentUser(req), body));
    });

    router.get('/slots/:id', requirePermission('slots.read'), (req, res) => {
      const id = slotId(req);
      loadScopedSlot(currentUser(req), id);
      res.json(loadSlotDto(id));
    });

    router.patch('/slots/:id', requirePermission('slots.manage'), (req, res) => {
      const id = slotId(req);
      const body = validate(PatchSchema, req.body);
      res.json(updateSlot(currentUser(req), id, body));
    });

    router.post('/slots/:id/cancel', requirePermission('slots.manage'), (req, res) => {
      const id = slotId(req);
      const body = validate(CancelSchema, req.body);
      res.json(cancelSlot(currentUser(req), id, body));
    });
  },
};
