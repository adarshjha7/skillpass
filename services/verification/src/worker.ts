import type { Redis } from 'ioredis';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import {
  appendEvent,
  EventBus,
  EventTypes,
  handleOnce,
  recordDeadLetter,
  signPayload,
  startLoop,
  type CertificateSnapshot,
  type Db,
  type EventEnvelope,
  type Logger,
} from '@skillpass/common';
import { cacheInvalidations, fanoutTasks, partnerChecks, partners, webhookDeliveries } from './schema.js';
import { applySnapshot, CERT_SUBJECTS, snapshotToRow, type CertCache } from './projection.js';

export interface WorkerSettings {
  baseBackoffMs: number;
  maxBackoffMs: number;
  maxAgeMs: number;
  timeoutMs: number;
}

const SERVICE = 'verification';

function webhookPayload(deliveryEventId: string, e: EventEnvelope, s: CertificateSnapshot) {
  return {
    eventId: deliveryEventId,
    type: e.type,
    occurredAt: e.occurredAt,
    data: {
      certificateNumber: s.number,
      status: s.status,
      valid: false,
      revokedAt: s.revokedAt,
      replacedBy: s.replacedByNumber,
    },
  };
}

export async function startWorker(db: Db, redis: Redis, cache: CertCache, bus: EventBus, log: Logger, ws: WorkerSettings) {
  // 1) Projection: certificate events -> read model (+ fan-out task when a certificate stops being valid)
  const CONSUMER = 'verification-projection';
  await bus.subscribe({
    durable: CONSUMER,
    subjects: CERT_SUBJECTS,
    onDeadLetter: (e, err, n) => recordDeadLetter(db, CONSUMER, e, err.message, n),
    handler: async (e) => {
      const snap = (e.data as { certificate: CertificateSnapshot }).certificate;
      await handleOnce(db, CONSUMER, e.id, async (tx) => {
        const changed = await applySnapshot(tx, 'certificate_view', snap);
        if (changed) {
          // Tell watchers only once the answer they will fetch has actually changed (not when the source event was published).
          await appendEvent(tx, SERVICE, {
            type: EventTypes.VerificationStatusChanged,
            aggregate: { type: 'certificate', id: snap.id, version: snap.version },
            refs: { certificateId: snap.id, certificateNumber: snap.number, batchId: snap.batchId },
            scope: { centreId: snap.centreId, districtId: snap.districtId },
            data: { number: snap.number, status: snap.status, version: snap.version },
          });
        }
        if (changed && snap.status !== 'VALID') {
          await tx.insert(fanoutTasks).values({ eventId: e.id, number: snap.number, eventType: e.type, payload: e }).onConflictDoNothing();
        }
      });
      // Always (re)write the cache, also on redelivery: a crash between commit and cache write is healed here.
      await cache.refresh(db, snapshotToRow(snap));
    },
  });

  // 2) Fan-out: runs strictly after the view change committed, so it sees every partner who could have read the old state.
  const fanout = startLoop(
    'fanout',
    300,
    () =>
      db.transaction(async (tx) => {
        const tasks = await tx.select().from(fanoutTasks).where(eq(fanoutTasks.status, 'PENDING')).limit(50).for('update', { skipLocked: true });
        for (const t of tasks) {
          const e = t.payload as EventEnvelope;
          const snap = (e.data as { certificate: CertificateSnapshot }).certificate;
          const checks = await tx
            .select({ partnerId: partnerChecks.partnerId })
            .from(partnerChecks)
            .innerJoin(partners, eq(partners.id, partnerChecks.partnerId))
            .where(and(eq(partnerChecks.number, t.number), sql`${partners.webhookUrl} is not null`));
          if (checks.length) {
            await tx
              .insert(webhookDeliveries)
              .values(checks.map((c) => ({ partnerId: c.partnerId, eventId: e.id, number: t.number, eventType: e.type, payload: webhookPayload(e.id, e, snap) })))
              .onConflictDoNothing();
          }
          await tx.update(fanoutTasks).set({ status: 'DONE' }).where(eq(fanoutTasks.eventId, t.eventId));
        }
        return tasks.length;
      }),
    log,
  );

  // 3) Webhook dispatcher: signed POSTs, exponential backoff, gives up (DEAD) only after maxAge.
  const dispatch = startLoop(
    'webhooks',
    500,
    async () => {
      const claimed = await db.execute(sql`
        update webhook_deliveries set leased_until = now() + interval '30 seconds'
        where id in (
          select id from webhook_deliveries
          where status = 'PENDING' and next_attempt_at <= now() and (leased_until is null or leased_until < now())
          order by next_attempt_at limit 20 for update skip locked)
        returning id`);
      const ids = (claimed.rows as Array<{ id: string }>).map((r) => r.id);
      if (!ids.length) return 0;
      const rows = await db
        .select({ w: webhookDeliveries, url: partners.webhookUrl, secret: partners.webhookSecret, partner: partners.name })
        .from(webhookDeliveries)
        .innerJoin(partners, eq(partners.id, webhookDeliveries.partnerId))
        .where(inArray(webhookDeliveries.id, ids));
      await Promise.all(rows.map((r) => deliver(r)));
      return ids.length;
    },
    log,
  );

  async function deliver(r: { w: typeof webhookDeliveries.$inferSelect; url: string | null; secret: string; partner: string }) {
    const body = JSON.stringify({ deliveryId: r.w.id, ...(r.w.payload as object) });
    let status: number | undefined;
    let error: string | undefined;
    try {
      const res = await fetch(r.url!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-skillpass-signature': signPayload(r.secret, body),
          'x-skillpass-delivery-id': r.w.id,
          'x-skillpass-event': r.w.eventType,
          'user-agent': 'SkillPass-Webhooks/1.0',
        },
        body,
        signal: AbortSignal.timeout(ws.timeoutMs),
      });
      status = res.status;
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message;
    }
    const attempts = r.w.attempts + 1;
    await db.transaction(async (tx) => {
      if (!error) {
        await tx.update(webhookDeliveries).set({ status: 'DELIVERED', attempts, lastStatus: status, lastError: null, deliveredAt: new Date(), leasedUntil: null }).where(eq(webhookDeliveries.id, r.w.id));
        await appendEvent(tx, SERVICE, {
          type: EventTypes.WebhookDelivered,
          aggregate: { type: 'webhook', id: r.w.id, version: attempts },
          refs: { deliveryId: r.w.id, partnerId: r.w.partnerId, certificateNumber: r.w.number },
          data: { deliveryId: r.w.id, partner: r.partner, number: r.w.number, eventType: r.w.eventType, attempts },
        });
        return;
      }
      const age = Date.now() - r.w.createdAt.getTime();
      if (age > ws.maxAgeMs) {
        await tx.update(webhookDeliveries).set({ status: 'DEAD', attempts, lastStatus: status, lastError: error, leasedUntil: null }).where(eq(webhookDeliveries.id, r.w.id));
        await appendEvent(tx, SERVICE, {
          type: EventTypes.WebhookDead,
          aggregate: { type: 'webhook', id: r.w.id, version: attempts },
          refs: { deliveryId: r.w.id, partnerId: r.w.partnerId, certificateNumber: r.w.number },
          data: { deliveryId: r.w.id, partner: r.partner, number: r.w.number, attempts, lastError: error },
        });
        return;
      }
      const delay = Math.min(ws.maxBackoffMs, ws.baseBackoffMs * 2 ** (attempts - 1));
      await tx
        .update(webhookDeliveries)
        .set({ attempts, lastStatus: status, lastError: error, leasedUntil: null, nextAttemptAt: new Date(Date.now() + delay) })
        .where(eq(webhookDeliveries.id, r.w.id));
    });
    log.info({ deliveryId: r.w.id, partner: r.partner, attempts, ok: !error, error }, 'webhook attempt');
  }

  // 4) Retry cache invalidations that failed while Redis was unreachable.
  const invalidations = startLoop(
    'cache-invalidations',
    1000,
    async () => {
      if (!cache.ready) return 0;
      const rows = await db.select().from(cacheInvalidations).limit(500);
      if (!rows.length) return 0;
      await cache.del(rows.map((r) => r.number));
      await db.delete(cacheInvalidations).where(inArray(cacheInvalidations.number, rows.map((r) => r.number)));
      return rows.length;
    },
    log,
  );

  // 5) Drain partner checks buffered in Redis while Postgres was down; notify about anything already changed.
  const drain = startLoop(
    'pending-checks',
    2000,
    async () => {
      if (redis.status !== 'ready') return 0;
      const raw = await redis.lrange('pending_checks', 0, 499);
      if (!raw.length) return 0;
      const items = raw.map((r) => JSON.parse(r) as { partnerId: string; number: string });
      await db.transaction(async (tx) => {
        await tx.insert(partnerChecks).values(items.map((i) => ({ partnerId: i.partnerId, number: i.number }))).onConflictDoNothing();
        const changed = await tx.execute(sql`select number from certificate_view where status <> 'VALID' and number in (${sql.join(items.map((i) => sql`${i.number}`), sql`, `)})`);
        for (const row of changed.rows as Array<{ number: string }>) {
          // re-emit a fan-out for the latest state of this certificate
          const [last] = (await tx.execute(sql`select event_id from fanout_tasks where number = ${row.number} order by created_at desc limit 1`)).rows as Array<{ event_id: string }>;
          if (last) await tx.update(fanoutTasks).set({ status: 'PENDING' }).where(eq(fanoutTasks.eventId, last.event_id));
        }
      });
      await redis.ltrim('pending_checks', raw.length, -1);
      return raw.length;
    },
    log,
  );

  // housekeeping: forget fan-out tasks older than a week
  const cleanup = startLoop('cleanup', 3600_000, async () => {
    await db.delete(fanoutTasks).where(and(eq(fanoutTasks.status, 'DONE'), lt(fanoutTasks.createdAt, new Date(Date.now() - 7 * 86400_000))));
  }, log);

  return () => [fanout, dispatch, invalidations, drain, cleanup].forEach((l) => l.stop());
}
