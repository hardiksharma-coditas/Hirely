// In-process domain event bus with a transactional outbox (domain_events table).
//
//   // producer (M3/M4/M5), inside the same db.transaction() as the state change:
//   events.emit('round.booked', { round_id, round_number, candidate, slot }, { actorUserId: req.user.id });
//
//   // consumer (M6), registered once at module registration time:
//   events.on('round.booked', async (evt) => { ... evt.event_id, evt.payload ... });
//
// emit() inserts a PENDING outbox row immediately (rolled back with the caller's transaction) and
// delivers to subscribers AFTER COMMIT. When every handler succeeds the row becomes DISPATCHED;
// a throwing handler marks it FAILED (attempts++, last_error) — events.dispatchPending() retries
// PENDING/FAILED rows (M6 may schedule it). Delivery is at-least-once: consumers must be idempotent
// on event_id (use processed_events). Tests: `await events.flush()` waits for in-flight handlers.

import { randomUUID } from 'node:crypto';
import { clock } from './clock';
import { db } from './db';
import type { DomainEvent, DomainEventPayloads, DomainEventType } from './eventTypes';
import { logger } from './logger';

export type EventHandler<T extends DomainEventType> = (event: DomainEvent<T>) => void | Promise<void>;

interface Registration {
  type: DomainEventType | '*';
  handler: EventHandler<DomainEventType>;
  name: string;
}

const registrations: Registration[] = [];
const inFlight = new Set<Promise<void>>();

function handlersFor(type: DomainEventType): Registration[] {
  return registrations.filter((r) => r.type === type || r.type === '*');
}

async function deliver(event: DomainEvent): Promise<void> {
  const hs = handlersFor(event.type);
  if (hs.length === 0) return; // no subscriber yet: row stays PENDING for dispatchPending()
  const errors: string[] = [];
  for (const r of hs) {
    try {
      await r.handler(event);
    } catch (err) {
      errors.push(`${r.name}: ${err instanceof Error ? err.message : String(err)}`);
      logger.error('event handler failed', { type: event.type, eventId: event.event_id, handler: r.name, error: String(err) });
    }
  }
  try {
    if (errors.length === 0) {
      db.run(`UPDATE domain_events SET status = 'DISPATCHED', dispatched_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?`, [
        clock.nowIso(),
        event.event_id,
      ]);
    } else {
      db.run(`UPDATE domain_events SET status = 'FAILED', attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE id = ?`, [
        errors.join('; ').slice(0, 1000),
        new Date(clock.now().getTime() + 60_000).toISOString(),
        event.event_id,
      ]);
    }
  } catch (err) {
    // DB may have been swapped/closed (tests) — never crash the process over bookkeeping.
    logger.warn('could not update outbox row', { eventId: event.event_id, error: String(err) });
  }
}

function schedule(event: DomainEvent): void {
  const p: Promise<void> = Promise.resolve()
    .then(() => deliver(event))
    .finally(() => inFlight.delete(p));
  inFlight.add(p);
}

function emit<T extends DomainEventType>(
  type: T,
  payload: DomainEventPayloads[T],
  opts: { actorUserId?: string | null; schemaVersion?: number } = {},
): DomainEvent<T> {
  const event: DomainEvent<T> = {
    event_id: randomUUID(),
    type,
    schema_version: opts.schemaVersion ?? 1,
    occurred_at: clock.nowIso(),
    actor_user_id: opts.actorUserId ?? null,
    payload,
  };
  db.run(
    `INSERT INTO domain_events (id, type, schema_version, payload, actor_user_id, occurred_at, status)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`,
    [event.event_id, type, event.schema_version, JSON.stringify(payload), event.actor_user_id, event.occurred_at],
  );
  db.afterCommit(() => schedule(event as DomainEvent));
  return event;
}

function on<T extends DomainEventType>(type: T | '*', handler: EventHandler<T>, name?: string): () => void {
  const reg: Registration = { type, handler: handler as EventHandler<DomainEventType>, name: name ?? handler.name ?? 'anonymous' };
  registrations.push(reg);
  return () => {
    const i = registrations.indexOf(reg);
    if (i >= 0) registrations.splice(i, 1);
  };
}

/** Wait until all scheduled deliveries (including ones they trigger) have finished. */
async function flush(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

/** Re-deliver PENDING/FAILED outbox rows that are due (crash recovery / retries). Returns how many were scheduled. */
function dispatchPending(limit = 100, maxAttempts = 8): number {
  const rows = db.all<{ id: string; type: DomainEventType; schema_version: number; payload: string; actor_user_id: string | null; occurred_at: string }>(
    `SELECT id, type, schema_version, payload, actor_user_id, occurred_at FROM domain_events
     WHERE status IN ('PENDING','FAILED') AND attempts < ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
     ORDER BY occurred_at LIMIT ?`,
    [maxAttempts, clock.nowIso(), limit],
  );
  for (const r of rows) {
    schedule({
      event_id: r.id,
      type: r.type,
      schema_version: r.schema_version,
      occurred_at: r.occurred_at,
      actor_user_id: r.actor_user_id,
      payload: JSON.parse(r.payload),
    });
  }
  return rows.length;
}

/** Remove every subscriber (tests). */
function clearHandlers(): void {
  registrations.length = 0;
}

export const events = { emit, on, flush, dispatchPending, clearHandlers };
