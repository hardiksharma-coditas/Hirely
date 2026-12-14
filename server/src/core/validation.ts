// zod validation helpers. Validation failures become ApiError(400, 'VALIDATION_ERROR', { fields: [...] }).
//
//   const body = validate(CreateSlotSchema, req.body);
//   const q = validate(ListQuerySchema, req.query);
//   const body = validate(Schema, req.body, { status: 422 });   // M1/M4 specs use 422

import { z } from 'zod';
import { ApiError, zodDetails } from './errors';

export { z };

export function validate<S extends z.ZodType>(
  schema: S,
  data: unknown,
  opts: { status?: number; code?: string } = {},
): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) throw new ApiError(opts.status ?? 400, opts.code ?? 'VALIDATION_ERROR', zodDetails(result.error));
  return result.data;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Common schemas. */
export const zs = {
  /** Any uuid (lenient about version). */
  id: () => z.string().regex(UUID_RE, 'Must be a valid id'),
  /** ISO-8601 date-time WITH an offset or Z (spec 02: inputs without offset are rejected). Returns the string. */
  isoDateTime: () =>
    z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/, 'Must be ISO-8601 with an offset')
      .refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date-time'),
  /** 'YYYY-MM-DD'. */
  date: () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD'),
  /** Trimmed non-empty string with max length. */
  text: (max: number, min = 1) => z.string().trim().min(min).max(max),
  /** Query-string boolean ("true"/"false"/"1"/"0"). */
  boolString: () =>
    z
      .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
      .transform((v) => v === true || v === 'true' || v === '1'),
  /** page / pageSize from the query string. */
  pagination: (maxPageSize = 100, defaultPageSize = 50) =>
    z.object({
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(maxPageSize).default(defaultPageSize),
    }),
  /** Optimistic-lock version. */
  version: () => z.coerce.number().int().min(1),
};

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}
