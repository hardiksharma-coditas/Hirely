// Express Request augmentation + small HTTP helpers shared by all modules.
import { randomUUID } from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import type { Role } from '../../../shared/enums';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  active: boolean;
  mustChangePassword: boolean;
}

export interface AuthSession {
  id: string;
  userId: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by the session middleware when a valid session cookie is present. */
      user?: AuthUser;
      authSession?: AuthSession;
      /** Correlation id (X-Request-Id header or generated). */
      requestId?: string;
    }
  }
}

export const requestIdMiddleware: RequestHandler = (req, res, next) => {
  const incoming = req.get('x-request-id');
  req.requestId = incoming && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
};

/** Mark a response as never cacheable (file streams, signed-link responses, PII). */
export function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
}
