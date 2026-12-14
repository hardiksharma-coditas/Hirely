// ApiError + the error middleware. Every non-2xx response has the shape
//   { "error": { "code": "STRING_CODE", "message": "human text", "details": {...} | null, "requestId": "..." } }
//
//   throw new ApiError(409, 'SLOT_OVERLAP', { conflicts }, 'This slot overlaps another slot.');
//   throw ApiError.notFound('SLOT_NOT_FOUND');
// Express 5 forwards errors thrown in async handlers to the error middleware automatically.

import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { logger } from './logger';

const DEFAULT_MESSAGES: Record<string, string> = {
  VALIDATION_ERROR: 'The request is invalid.',
  UNAUTHENTICATED: 'Please log in.',
  FORBIDDEN: "You don't have permission to do this.",
  PASSWORD_CHANGE_REQUIRED: 'You must change your password first.',
  CSRF_INVALID: 'Missing or invalid CSRF token. Reload the page and try again.',
  NOT_FOUND: 'Not found.',
  VERSION_CONFLICT: 'This record changed since you loaded it. Reload and try again.',
  STATE_CONFLICT: 'The action is not allowed in the current state.',
  FILE_PURGED: 'This file was deleted under the retention policy.',
  LINK_EXPIRED: 'This link has expired.',
  FILE_TOO_LARGE: 'The file is too large.',
  UNSUPPORTED_MEDIA_TYPE: 'Unsupported file type.',
  RATE_LIMITED: 'Too many requests. Try again later.',
  INTERNAL: 'Something went wrong.',
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, details?: unknown, message?: string) {
    super(message ?? DEFAULT_MESSAGES[code] ?? code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details ?? null;
  }

  static badRequest(code = 'VALIDATION_ERROR', details?: unknown, message?: string) {
    return new ApiError(400, code, details, message);
  }
  static unauthenticated(code = 'UNAUTHENTICATED', details?: unknown, message?: string) {
    return new ApiError(401, code, details, message);
  }
  static forbidden(code = 'FORBIDDEN', details?: unknown, message?: string) {
    return new ApiError(403, code, details, message);
  }
  static notFound(code = 'NOT_FOUND', details?: unknown, message?: string) {
    return new ApiError(404, code, details, message);
  }
  static conflict(code = 'STATE_CONFLICT', details?: unknown, message?: string) {
    return new ApiError(409, code, details, message);
  }
  static gone(code = 'FILE_PURGED', details?: unknown, message?: string) {
    return new ApiError(410, code, details, message);
  }
  static unprocessable(code: string, details?: unknown, message?: string) {
    return new ApiError(422, code, details, message);
  }
}

/** Shape a ZodError into `details.fields` (used by validate() and the error middleware). */
export function zodDetails(err: ZodError) {
  return {
    fields: err.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message, code: i.code })),
  };
}

export function errorBody(code: string, message: string, details: unknown, requestId?: string) {
  return { error: { code, message, details: details ?? null, requestId: requestId ?? null } };
}

/** 404 for unknown /api routes (mounted after all module routers). */
export const apiNotFound: RequestHandler = (req, res) => {
  res.status(404).json(errorBody('NOT_FOUND', `No route for ${req.method} ${req.path}`, null, req.requestId));
};

export const errorMiddleware: ErrorRequestHandler = (err, req, res, _next) => {
  const requestId = req.requestId;
  if (res.headersSent) {
    logger.error('error after headers sent', { requestId, error: String(err) });
    return;
  }
  if (err instanceof ApiError) {
    res.status(err.status).json(errorBody(err.code, err.message, err.details, requestId));
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json(errorBody('VALIDATION_ERROR', DEFAULT_MESSAGES.VALIDATION_ERROR, zodDetails(err), requestId));
    return;
  }
  // multer
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' && err.code.startsWith('LIMIT_')) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const code = err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'VALIDATION_ERROR';
    res.status(status).json(errorBody(code, DEFAULT_MESSAGES[code], { reason: err.code, field: (err as { field?: string }).field ?? null }, requestId));
    return;
  }
  // body-parser
  if (err && typeof err === 'object' && 'type' in err) {
    if (err.type === 'entity.parse.failed') {
      res.status(400).json(errorBody('VALIDATION_ERROR', 'Malformed JSON body.', null, requestId));
      return;
    }
    if (err.type === 'entity.too.large') {
      res.status(413).json(errorBody('PAYLOAD_TOO_LARGE', 'Request body too large.', null, requestId));
      return;
    }
  }
  logger.error('unhandled error', { requestId, method: req.method, path: req.path, error: err instanceof Error ? err.stack : String(err) });
  res.status(500).json(errorBody('INTERNAL', DEFAULT_MESSAGES.INTERNAL, null, requestId));
};
