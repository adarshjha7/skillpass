import { fileURLToPath } from 'node:url';
import type { Response } from 'express';
import { and, asc, desc, eq, or, sql, type SQL } from 'drizzle-orm';
import {
  ah,
  authenticate,
  badRequest,
  createApp,
  createDb,
  createLogger,
  env,
  envInt,
  EventBus,
  finalizeApp,
  loadPublicKey,
  onShutdown,
  redact,
  requireRole,
  runMigrations,
  user,
  verifyToken,
  type AuthUser,
  type EventEnvelope,
} from '@skillpass/common';
import { events } from './schema.js';

const SERVICE = 'activity';
const log = createLogger(SERVICE);

interface Client {
  res: Response;
  user?: AuthUser;
  certificateNumber?: string;
}

/** Can this user see this event? Centres see their own centre, officers their district, quality/state everything. */
function visible(u: AuthUser, scope: { centreId?: string | null; districtId?: string | null }) {
  if (u.role === 'STATE' || u.role === 'QUALITY') return true;
  if (u.role === 'DISTRICT_OFFICER') return !!scope.districtId && scope.districtId === u.districtId;
  if (u.role === 'CENTRE') return !!scope.centreId && scope.centreId === u.centreId;
  return false;
}

async function main() {
  const { pool, db } = createDb(env('DATABASE_URL'));
  await runMigrations(pool, db, fileURLToPath(new URL('../drizzle', import.meta.url)), log);
  const bus = await EventBus.connect(env('NATS_URL', 'nats://localhost:4222'), SERVICE, log);
  const publicKey = loadPublicKey();
  const auth = authenticate(publicKey);

  const app = createApp({
    service: SERVICE,
    log,
    ready: async () => ({ db: await pool.query('select 1').then(() => true, () => false), broker: bus.connected }),
  });

  const scopeFilter = (u: AuthUser): SQL | undefined =>
    u.role === 'CENTRE' ? eq(events.centreId, u.centreId ?? '-') : u.role === 'DISTRICT_OFFICER' ? eq(events.districtId, u.districtId ?? '-') : undefined;

  /** End-to-end timeline across services for one batch, certificate, message, correction or trace. */
  app.get(
    '/timeline',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const q = req.query as Record<string, string | undefined>;
      let filter: SQL | undefined;
      if (q.batchId) filter = eq(events.batchId, q.batchId);
      else if (q.certificateId) filter = eq(events.certificateId, q.certificateId);
      else if (q.certificateNumber) filter = or(eq(events.certificateNumber, q.certificateNumber), sql`${events.payload}->'data'->'certificate'->>'replacesNumber' = ${q.certificateNumber}`);
      else if (q.messageId) filter = eq(events.messageId, q.messageId);
      else if (q.correctionId) filter = eq(events.correctionId, q.correctionId);
      else if (q.traceId) filter = eq(events.traceId, q.traceId);
      else if (q.caseId) filter = eq(events.caseId, q.caseId);
      else throw badRequest('Give one of batchId, certificateId, certificateNumber, messageId, correctionId, traceId, caseId');
      const rows = await db.select().from(events).where(and(filter, scopeFilter(u))).orderBy(asc(events.occurredAt), asc(events.seq)).limit(2000);
      res.json(rows);
    }),
  );

  app.get(
    '/events/recent',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const rows = await db
        .select()
        .from(events)
        .where(and(scopeFilter(u), typeof req.query.type === 'string' ? eq(events.type, req.query.type) : undefined))
        .orderBy(desc(events.seq))
        .limit(Math.min(Number(req.query.limit) || 100, 500));
      res.json(rows);
    }),
  );

  app.get(
    '/stats',
    auth,
    requireRole('STATE'),
    ah(async (_req, res) => {
      const r = await db.execute(sql`select type, count(*)::int as n, max(occurred_at) as last from events group by type order by type`);
      res.json(r.rows);
    }),
  );

  // ---------------- real time (Server-Sent Events) ----------------
  const clients = new Set<Client>();
  const open = (res: Response) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n\n');
  };

  /** EventSource cannot send headers, so the (short-lived) token comes as a query parameter. */
  app.get('/stream', (req, res) => {
    let u: AuthUser;
    try {
      u = verifyToken(String(req.query.token ?? ''), publicKey);
    } catch {
      res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Invalid token' } });
      return;
    }
    open(res);
    const c: Client = { res, user: u };
    clients.add(c);
    req.on('close', () => clients.delete(c));
  });

  /** Anyone looking at a certificate (public page, candidate) hears when its status changes. Status only, no personal data. */
  app.get('/public/stream/certificates/:number', (req, res) => {
    open(res);
    const c: Client = { res, certificateNumber: String(req.params.number).toUpperCase() };
    clients.add(c);
    req.on('close', () => clients.delete(c));
  });

  const heartbeat = setInterval(() => {
    for (const c of clients) c.res.write(': ping\n\n');
  }, 15000);

  bus.subscribeLive('sp.>', (e: EventEnvelope) => {
    const hint = { id: e.id, type: e.type, refs: e.refs, occurredAt: e.occurredAt, traceId: e.traceId };
    const line = `event: change\ndata: ${JSON.stringify(hint)}\n\n`;
    for (const c of clients) {
      if (c.user && visible(c.user, e.scope)) c.res.write(line);
      else if (c.certificateNumber && e.type === 'verification.status.changed' && e.refs.certificateNumber === c.certificateNumber) {
        c.res.write(`event: status\ndata: ${JSON.stringify({ type: e.type, number: c.certificateNumber, occurredAt: e.occurredAt })}\n\n`);
      }
    }
  });

  finalizeApp(app, log);

  // ---------------- durable audit log ----------------
  await bus.subscribe({
    durable: 'activity-log',
    subjects: ['sp.>'],
    handler: async (e) => {
      await db
        .insert(events)
        .values({
          eventId: e.id,
          type: e.type,
          source: e.source,
          occurredAt: new Date(e.occurredAt),
          traceId: e.traceId,
          causationId: e.causationId,
          aggregateType: e.aggregate.type,
          aggregateId: e.aggregate.id,
          aggregateVersion: String(e.aggregate.version),
          batchId: e.refs.batchId,
          caseId: e.refs.caseId,
          certificateId: e.refs.certificateId,
          certificateNumber: e.refs.certificateNumber,
          messageId: e.refs.messageId,
          correctionId: e.refs.correctionId,
          centreId: e.scope.centreId,
          districtId: e.scope.districtId,
          actorId: e.actor?.id,
          actorName: e.actor?.name,
          actorRole: e.actor?.role,
          onBehalfOf: e.actor?.onBehalfOf,
          payload: redact(e),
        })
        .onConflictDoNothing(); // duplicates are harmless: event id is the primary key
    },
  });

  const port = envInt('PORT', 4007);
  const server = app.listen(port, () => log.info({ port }, 'activity service listening'));
  onShutdown(log, server, [() => clearInterval(heartbeat), () => bus.close(), () => pool.end()]);
}

main().catch((err) => {
  log.fatal({ err: err.message, stack: err.stack }, 'failed to start');
  process.exit(1);
});
