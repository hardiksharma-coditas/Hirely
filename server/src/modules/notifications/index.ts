// Module: notifications (M6) — emails, in-app alerts, background jobs. Spec: specs/06-notifications-and-jobs.md.
//
// register(): alert/job routes + the domain event consumer ('*').
// start():    the in-process scheduler (dispatcher, sender, overstay, daily purge). main.ts only.
//
// Pure job entry points for tests / tooling (take `now`, use DB + ports only):
//   runOverstayCheck(now), runRetentionPurge(now), runNotificationSender(now), runEventDispatcher(now)
import type { Router } from 'express';
import type { ServerModule } from '../../core/types';
import { registerConsumers } from './consumers';
import { registerRoutes } from './routes';
import { startScheduler } from './scheduler';

export const module: ServerModule = {
  name: 'notifications',
  register(router: Router) {
    registerRoutes(router);
    registerConsumers();
  },
  start() {
    return startScheduler();
  },
};

export { handleDomainEvent, registerConsumers, resolveAlertsForVisit } from './consumers';
export { createNotification, runNotificationSender, backoffMs, BACKOFF_MINUTES } from './outbox';
export { runOverstayCheck, overstayCheckOnce } from './jobs/overstay';
export { runRetentionPurge, retentionPurgeOnce } from './jobs/purge';
export { runEventDispatcher, runSenderJob } from './jobs/dispatcher';
export { runJob, acquireLock, releaseLock } from './jobs/runner';
export { countOpenAlerts, listAlerts, acknowledgeAlert } from './alerts';
export {
  getEmailSender,
  setEmailSender,
  MemoryEmailSender,
  OutboxEmailSender,
  SmtpEmailSender,
  TransientError,
  PermanentError,
  type EmailSender,
  type EmailMessage,
} from './email/sender';
