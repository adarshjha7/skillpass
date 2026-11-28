import { fileURLToPath } from 'node:url';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  ah,
  authenticate,
  conflict,
  createApp,
  createDb,
  createLogger,
  currentTrace,
  env,
  envInt,
  EventBus,
  finalizeApp,
  handleOnce,
  HttpError,
  loadPublicKey,
  notFound,
  onShutdown,
  OutboxRelay,
  parse,
  recordDeadLetter,
  requireRole,
  runMigrations,
  startLoop,
  verifySignature,
  type CertificateIssuedData,
} from '@skillpass/common';
import { attempts, messages } from './schema.js';
import { applyReceipt, breakers, claimMessage, SERVICE, step, type DeliverySettings } from './delivery.js';

const log = createLogger(SERVICE);

async function main() {
  const { pool, db } = createDb(env('DATABASE_URL'));
  await runMigrations(pool, db, fileURLToPath(new URL('../drizzle', import.meta.url)), log);
  const bus = await EventBus.connect(env('NATS_URL', 'nats://localhost:4222'), SERVICE, log);
  const relay = new OutboxRelay(db, bus, log);
  relay.start();
  const auth = authenticate(loadPublicKey());

  const s: DeliverySettings = {
    providers: { WHATSAPP: env('WHATSAPP_API_URL', 'http://localhost:4010/whatsapp'), SMS: env('SMS_API_URL', 'http://localhost:4010/sms') },
    callbackBase: env('NOTIFICATION_CALLBACK_BASE', 'http://localhost:4005'),
    providerSecret: env('PROVIDER_WEBHOOK_SECRET', 'dev-provider-secret'),
    maxAttempts: { WHATSAPP: envInt('WHATSAPP_MAX_ATTEMPTS', 3), SMS: envInt('SMS_MAX_ATTEMPTS', 5) },
    callTimeoutMs: envInt('PROVIDER_TIMEOUT_MS', 3000),
    receiptTimeoutMs: envInt('RECEIPT_TIMEOUT_MS', 20000),
    baseBackoffMs: envInt('RETRY_BASE_MS', 1000),
  };

  const app = createApp({
    service: SERVICE,
    log,
    ready: async () => ({ db: await pool.query('select 1').then(() => true, () => false), broker: bus.connected }),
  });

  /** Delivery receipts from WhatsApp / SMS providers, authenticated with an HMAC signature. */
  app.post(
    '/webhooks/receipts/:channel',
    ah(async (req, res) => {
      if (!verifySignature(s.providerSecret, req.rawBody ?? '', req.header('x-signature'))) throw new HttpError(401, 'BAD_SIGNATURE', 'Signature check failed');
      const channel = req.params.channel === 'whatsapp' ? 'WHATSAPP' : req.params.channel === 'sms' ? 'SMS' : null;
      if (!channel) throw notFound();
      const body = parse(z.object({ idempotencyKey: z.string().min(10).max(200), status: z.enum(['delivered', 'failed']), id: z.string().optional() }), req.body);
      const outcome = await applyReceipt(db, s, channel, body.idempotencyKey, body.status);
      log.info({ channel, key: body.idempotencyKey, status: body.status, outcome }, 'receipt');
      res.json({ outcome });
    }),
  );

  app.get(
    '/messages',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const q = req.query;
      const rows = await db
        .select()
        .from(messages)
        .where(
          and(
            typeof q.status === 'string' ? eq(messages.status, q.status) : undefined,
            typeof q.batchId === 'string' ? eq(messages.batchId, q.batchId) : undefined,
            typeof q.certificateId === 'string' ? eq(messages.certificateId, q.certificateId) : undefined,
          ),
        )
        .orderBy(desc(messages.updatedAt))
        .limit(500);
      res.json(rows);
    }),
  );

  app.get(
    '/messages/:id',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const [m] = await db.select().from(messages).where(eq(messages.id, req.params.id!));
      if (!m) throw notFound('Message not found');
      res.json({ ...m, attempts: await db.select().from(attempts).where(eq(attempts.messageId, m.id)).orderBy(attempts.createdAt) });
    }),
  );

  app.post(
    '/messages/:id/retry',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const [m] = await db
        .update(messages)
        .set({ status: 'PENDING', channel: 'WHATSAPP', whatsappAttempts: 0, smsAttempts: 0, currentKey: null, retrySameKey: 0, nextAttemptAt: new Date(), updatedAt: new Date() })
        .where(and(eq(messages.id, req.params.id!), eq(messages.status, 'FAILED')))
        .returning();
      if (!m) throw conflict('Only FAILED messages can be retried');
      res.json(m);
    }),
  );

  app.get('/internal/breakers', (_req, res) => {
    res.json({ whatsapp: breakers.WHATSAPP.state, sms: breakers.SMS.state });
  });

  finalizeApp(app, log);

  // ---------- consumer: each issued certificate gets exactly one message ----------
  const CONSUMER = 'notification-intake';
  await bus.subscribe({
    durable: CONSUMER,
    subjects: ['sp.certificate.issued'],
    onDeadLetter: (e, err, n) => recordDeadLetter(db, CONSUMER, e, err.message, n),
    handler: async (e) => {
      const d = e.data as unknown as CertificateIssuedData;
      await handleOnce(db, CONSUMER, e.id, async (tx) => {
        const c = d.certificate;
        const body =
          d.reason === 'CORRECTION'
            ? `SkillPass: your corrected certificate ${c.number} for ${c.courseName} (replaces ${c.replacesNumber}) is ready. View/download: ${d.delivery.candidateLink}`
            : `SkillPass: Congratulations ${c.candidateName}! Your certificate ${c.number} for ${c.courseName} is ready. View/download: ${d.delivery.candidateLink}`;
        await tx
          .insert(messages)
          .values({
            certificateId: c.id,
            certificateNumber: c.number,
            batchId: c.batchId,
            centreId: c.centreId,
            districtId: c.districtId,
            phone: d.delivery.phone,
            body,
            traceId: currentTrace()?.traceId,
          })
          .onConflictDoNothing();
      });
    },
  });

  // ---------- delivery workers ----------
  const workers = Array.from({ length: envInt('DELIVERY_CONCURRENCY', 8) }, (_, i) =>
    startLoop(
      `delivery-${i}`,
      300,
      async () => {
        const m = await claimMessage(db);
        if (!m) return 0;
        await step(db, s, m, log);
        return 1;
      },
      log,
    ),
  );

  const port = envInt('PORT', 4005);
  const server = app.listen(port, () => log.info({ port }, 'notification service listening'));
  onShutdown(log, server, [() => workers.forEach((w) => w.stop()), () => relay.stop(), () => bus.close(), () => pool.end()]);
}

main().catch((err) => {
  log.fatal({ err: err.message, stack: err.stack }, 'failed to start');
  process.exit(1);
});
