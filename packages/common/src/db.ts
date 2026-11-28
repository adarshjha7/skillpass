import pg from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { bigserial, integer, jsonb, pgTable, primaryKey, serial, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { buildEvent, type EventEnvelope, type NewEvent } from './events.js';
import type { Logger } from './logger.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Db = NodePgDatabase<any>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

/**
 * Transactional outbox. A service writes its state change AND the event describing it in one
 * database transaction; a relay publishes unpublished rows to the broker afterwards. The event can
 * therefore never be lost (it is committed with the change) and never be emitted for a change that
 * rolled back. Rows are never deleted: the outbox is also the service's own append-only event log.
 */
export const outbox = pgTable('outbox', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  id: uuid('id').notNull().unique(),
  type: text('type').notNull(),
  aggregateId: text('aggregate_id').notNull(),
  payload: jsonb('payload').$type<EventEnvelope>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp('published_at', { withTimezone: true }),
});

/** Inbox: (consumer, event id) pairs already applied. Makes every consumer idempotent. */
export const processedEvents = pgTable(
  'processed_events',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.eventId] })],
);

/** Events a consumer gave up on after max deliveries — visible to operators, replayable. */
export const deadLetters = pgTable('dead_letters', {
  id: serial('id').primaryKey(),
  consumer: text('consumer').notNull(),
  eventId: uuid('event_id').notNull(),
  type: text('type').notNull(),
  payload: jsonb('payload').notNull(),
  error: text('error').notNull(),
  deliveries: integer('deliveries').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export function createDb(connectionString: string, max = 10): { pool: pg.Pool; db: Db } {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
  // A dropped idle connection must not crash the process.
  pool.on('error', () => undefined);
  return { pool, db: drizzle(pool) };
}

/** Runs migrations under a Postgres advisory lock so several replicas can start at once safely. */
export async function runMigrations(pool: pg.Pool, db: Db, migrationsFolder: string, log: Logger) {
  for (let attempt = 1; ; attempt++) {
    try {
      const client = await pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(727272)');
        await migrate(db, { migrationsFolder });
      } finally {
        await client.query('SELECT pg_advisory_unlock(727272)').catch(() => undefined);
        client.release();
      }
      log.info('migrations applied');
      return;
    } catch (err) {
      if (attempt >= 30) throw err;
      log.warn({ err: (err as Error).message, attempt }, 'database not ready, retrying migrations');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

/** Append an event to the outbox inside the caller's transaction. */
export async function appendEvent<T>(tx: DbOrTx, source: string, e: NewEvent<T>): Promise<EventEnvelope<T>> {
  const envelope = buildEvent(source, e);
  await tx.insert(outbox).values({
    id: envelope.id,
    type: envelope.type,
    aggregateId: envelope.aggregate.id,
    payload: envelope as unknown as EventEnvelope,
  });
  return envelope;
}

/**
 * Apply `fn` exactly once per (consumer, event). The inbox insert and the handler's writes share
 * one transaction: if the process dies before commit, nothing happened and the redelivered event
 * is applied normally; if it dies after commit but before the broker ack, the redelivery is skipped.
 */
export async function handleOnce(
  db: Db,
  consumer: string,
  eventId: string,
  fn: (tx: Tx) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(processedEvents)
      .values({ consumer, eventId })
      .onConflictDoNothing()
      .returning({ eventId: processedEvents.eventId });
    if (inserted.length === 0) return false;
    await fn(tx);
    return true;
  });
}

export async function recordDeadLetter(db: Db, consumer: string, event: EventEnvelope, error: string, deliveries: number) {
  await db.insert(deadLetters).values({
    consumer,
    eventId: event.id,
    type: event.type,
    payload: event,
    error: error.slice(0, 2000),
    deliveries,
  });
}

export interface Publisher {
  publish(event: EventEnvelope): Promise<void>;
}

/** Publishes committed outbox rows. Safe with many replicas (SKIP LOCKED) and after crashes (msgID dedupe on the broker). */
export class OutboxRelay {
  private timer?: NodeJS.Timeout;
  private stopped = false;
  constructor(
    private readonly db: Db,
    private readonly bus: Publisher,
    private readonly log: Logger,
    private readonly intervalMs = 200,
  ) {}

  start() {
    const loop = async () => {
      if (this.stopped) return;
      let published = 0;
      try {
        published = await this.tick();
      } catch (err) {
        this.log.warn({ err: (err as Error).message }, 'outbox relay tick failed; will retry');
      }
      this.timer = setTimeout(loop, published > 0 ? 0 : this.intervalMs);
    };
    void loop();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  async tick(): Promise<number> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(outbox)
        .where(isNull(outbox.publishedAt))
        .orderBy(asc(outbox.seq))
        .limit(200)
        .for('update', { skipLocked: true });
      if (rows.length === 0) return 0;
      for (const row of rows) await this.bus.publish(row.payload);
      await tx
        .update(outbox)
        .set({ publishedAt: new Date() })
        .where(inArray(outbox.seq, rows.map((r) => r.seq)));
      return rows.length;
    });
  }

  async pending(): Promise<number> {
    const [row] = await this.db.select({ n: sql<number>`count(*)::int` }).from(outbox).where(isNull(outbox.publishedAt));
    return row?.n ?? 0;
  }
}

/** Re-publish this service's whole event log (e.g. after the broker lost its data). Consumers dedupe by event id. */
export async function republishOutbox(db: Db, fromSeq = 0): Promise<number> {
  const res = await db.update(outbox).set({ publishedAt: null }).where(and(sql`${outbox.seq} >= ${fromSeq}`)).returning({ seq: outbox.seq });
  return res.length;
}

export async function outboxEventsFor(db: Db, aggregateId: string) {
  return db.select().from(outbox).where(eq(outbox.aggregateId, aggregateId)).orderBy(asc(outbox.seq));
}
