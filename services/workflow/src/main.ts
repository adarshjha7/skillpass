import { fileURLToPath } from 'node:url';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ah,
  authenticate,
  createApp,
  createDb,
  createLogger,
  env,
  envInt,
  EventBus,
  EventTypes,
  finalizeApp,
  handleOnce,
  loadPublicKey,
  notFound,
  onShutdown,
  OutboxRelay,
  parse,
  recordDeadLetter,
  requireRole,
  runMigrations,
  startLoop,
  user,
  type AuthUser,
  type BatchSubmittedData,
} from '@skillpass/common';
import { assignments, cases, delegations, officers, overrides, policies, votes } from './schema.js';
import {
  ACTIVE_STAGES,
  decide,
  DEFAULT_POLICY,
  endDelegation,
  handleOverdue,
  latestPolicy,
  overdueCaseIds,
  recordOverride,
  SERVICE,
  startDelegation,
  startReview,
} from './engine.js';

const log = createLogger(SERVICE);

async function main() {
  const { pool, db } = createDb(env('DATABASE_URL'));
  await runMigrations(pool, db, fileURLToPath(new URL('../drizzle', import.meta.url)), log);
  await db.insert(policies).values({ version: 1, ...DEFAULT_POLICY, createdBy: 'system' }).onConflictDoNothing();
  const bus = await EventBus.connect(env('NATS_URL', 'nats://localhost:4222'), SERVICE, log);
  const relay = new OutboxRelay(db, bus, log);
  relay.start();
  const publicKey = loadPublicKey();
  const auth = authenticate(publicKey);

  const app = createApp({
    service: SERVICE,
    log,
    ready: async () => ({ db: await pool.query('select 1').then(() => true, () => false), broker: bus.connected }),
  });

  const canSeeCase = async (u: AuthUser, c: typeof cases.$inferSelect) => {
    if (u.role === 'STATE' || u.role === 'QUALITY') return true;
    if (u.role === 'DISTRICT_OFFICER') {
      if (u.districtId === c.districtId) return true;
      const [a] = await db.select().from(assignments).where(and(eq(assignments.caseId, c.id), eq(assignments.officerId, u.id)));
      return !!a;
    }
    return u.role === 'CENTRE' && u.centreId === c.centreId;
  };

  const caseDetail = async (c: typeof cases.$inferSelect) => {
    const [a, v, o] = await Promise.all([
      db.select({ a: assignments, name: officers.name }).from(assignments).leftJoin(officers, eq(officers.userId, assignments.officerId)).where(and(eq(assignments.caseId, c.id), eq(assignments.revision, c.revision))),
      db.select().from(votes).where(eq(votes.caseId, c.id)).orderBy(votes.createdAt),
      db.select().from(overrides).where(and(eq(overrides.caseId, c.id), eq(overrides.revision, c.revision))),
    ]);
    return { ...c, assignments: a.map((r) => ({ ...r.a, officerName: r.name })), votes: v, overrides: o, overdue: !!c.deadline && c.deadline < new Date() };
  };

  /** What is waiting for me. */
  app.get(
    '/queue',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      if (u.role === 'DISTRICT_OFFICER') {
        const rows = await db
          .select({ c: cases, a: assignments, onBehalfOfName: officers.name })
          .from(assignments)
          .innerJoin(cases, eq(cases.id, assignments.caseId))
          .leftJoin(officers, eq(officers.userId, assignments.originalOfficerId))
          .where(and(eq(assignments.officerId, u.id), eq(assignments.status, 'ACTIVE'), eq(cases.stage, 'DISTRICT')))
          .orderBy(cases.deadline);
        res.json(rows.map((r) => ({ ...r.c, candidates: undefined, assignmentId: r.a.id, viaHandover: !!r.a.delegationId, onBehalfOf: r.a.delegationId ? r.onBehalfOfName : null })));
        return;
      }
      const stage = u.role === 'QUALITY' ? 'QUALITY' : u.role === 'STATE' ? 'STATE' : null;
      if (!stage) return void res.json([]);
      const rows = await db.select().from(cases).where(eq(cases.stage, stage)).orderBy(cases.deadline);
      res.json(rows.map((c) => ({ ...c, candidates: undefined })));
    }),
  );

  app.get(
    '/cases',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const stuck = req.query.stuck === 'true';
      const conds = [];
      if (u.role === 'DISTRICT_OFFICER') conds.push(eq(cases.districtId, u.districtId ?? '-'));
      if (u.role === 'CENTRE') conds.push(eq(cases.centreId, u.centreId ?? '-'));
      if (stuck) conds.push(inArray(cases.stage, [...ACTIVE_STAGES]), or(eq(cases.escalated, true), sql`${cases.deadline} < now()`));
      const rows = await db.select().from(cases).where(and(...conds)).orderBy(desc(cases.updatedAt)).limit(200);
      res.json(rows.map((c) => ({ ...c, candidates: undefined, overdue: !!c.deadline && c.deadline < new Date() })));
    }),
  );

  app.get(
    '/cases/by-batch/:batchId',
    auth,
    ah(async (req, res) => {
      const [c] = await db.select().from(cases).where(eq(cases.batchId, req.params.batchId!));
      if (!c || !(await canSeeCase(user(req), c))) throw notFound('Case not found');
      res.json(await caseDetail(c));
    }),
  );

  app.get(
    '/cases/:id',
    auth,
    ah(async (req, res) => {
      const [c] = await db.select().from(cases).where(eq(cases.id, req.params.id!));
      if (!c || !(await canSeeCase(user(req), c))) throw notFound('Case not found');
      res.json(await caseDetail(c));
    }),
  );

  app.post(
    '/cases/:id/decisions',
    auth,
    requireRole('DISTRICT_OFFICER', 'QUALITY', 'STATE'),
    ah(async (req, res) => {
      const body = parse(z.object({ decision: z.enum(['APPROVE', 'REJECT', 'RETURN']), reason: z.string().max(1000).optional() }), req.body);
      const c = await db.transaction((tx) => decide(tx, req.params.id!, user(req), body.decision, body.reason));
      res.json({ caseId: c.id, stage: c.stage, version: c.version });
    }),
  );

  app.post(
    '/cases/:id/overrides',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const body = parse(z.object({ candidateId: z.string().uuid(), reason: z.string().trim().min(10, 'Give a reason of at least 10 characters').max(1000) }), req.body);
      const o = await db.transaction((tx) => recordOverride(tx, req.params.id!, user(req), body.candidateId, body.reason));
      res.status(201).json(o);
    }),
  );

  app.get(
    '/officers',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const districtId = (req.query.districtId as string | undefined) ?? u.districtId;
      const rows = await db
        .select({
          userId: officers.userId,
          name: officers.name,
          districtId: officers.districtId,
          activeAssignments: sql<number>`(select count(*)::int from assignments a where a.officer_id = "officers"."user_id" and a.status = 'ACTIVE')`,
          onLeave: sql<boolean>`exists (select 1 from delegations d where d.from_officer_id = "officers"."user_id" and d.ended_at is null and d.ends_at > now())`,
        })
        .from(officers)
        .where(and(eq(officers.role, 'DISTRICT_OFFICER'), districtId ? eq(officers.districtId, districtId) : undefined));
      res.json(rows);
    }),
  );

  app.get(
    '/delegations',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const rows = await db
        .select()
        .from(delegations)
        .where(u.role === 'STATE' ? undefined : or(eq(delegations.fromOfficerId, u.id), eq(delegations.toOfficerId, u.id)))
        .orderBy(desc(delegations.createdAt))
        .limit(100);
      res.json(rows.map((d) => ({ ...d, active: !d.endedAt && d.endsAt > new Date() })));
    }),
  );

  app.post(
    '/delegations',
    auth,
    requireRole('DISTRICT_OFFICER'),
    ah(async (req, res) => {
      const body = parse(z.object({ toOfficerId: z.string().uuid(), endsAt: z.coerce.date(), reason: z.string().max(500).optional() }), req.body);
      const out = await db.transaction((tx) => startDelegation(tx, user(req), body.toOfficerId, body.endsAt, body.reason));
      res.status(201).json(out);
    }),
  );

  app.post(
    '/delegations/:id/end',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      res.json(await db.transaction((tx) => endDelegation(tx, req.params.id!, u.id, u)));
    }),
  );

  app.get(
    '/policy',
    auth,
    ah(async (_req, res) => {
      res.json(await db.transaction((tx) => latestPolicy(tx)));
    }),
  );

  /** Policy is data: a new version applies to reviews started (or stages entered) after it. */
  app.put(
    '/policy',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const body = parse(
        z.object({
          districtQuorum: z.number().int().min(2, 'A district decision needs more than one officer').max(5),
          largeBatchThreshold: z.number().int().min(1).max(10000),
          slaSeconds: z.object({ DISTRICT: z.number().int().min(1), QUALITY: z.number().int().min(1), STATE: z.number().int().min(1) }),
        }),
        req.body,
      );
      const u = user(req);
      const row = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(4242)`);
        const cur = await latestPolicy(tx);
        const [p] = await tx.insert(policies).values({ version: cur.version + 1, ...body, createdBy: u.id }).returning();
        return p;
      });
      res.status(201).json(row);
    }),
  );

  finalizeApp(app, log);

  // ---------- consumers ----------
  await bus.subscribe({
    durable: 'workflow-roster',
    subjects: ['sp.identity.user.registered'],
    handler: async (e) => {
      const d = e.data as { userId: string; name: string; role: string; districtId: string | null; active: boolean };
      if (!['DISTRICT_OFFICER', 'QUALITY', 'STATE'].includes(d.role)) return;
      await db
        .insert(officers)
        .values({ userId: d.userId, name: d.name, role: d.role, districtId: d.districtId, active: d.active })
        .onConflictDoUpdate({ target: officers.userId, set: { name: d.name, role: d.role, districtId: d.districtId, active: d.active } });
    },
  });

  const INTAKE = 'workflow-intake';
  await bus.subscribe({
    durable: INTAKE,
    subjects: ['sp.batch.submitted'],
    onDeadLetter: (e, err, n) => recordDeadLetter(db, INTAKE, e, err.message, n),
    handler: async (e) => {
      if (e.type !== EventTypes.BatchSubmitted) return;
      await handleOnce(db, INTAKE, e.id, (tx) => startReview(tx, e.data as unknown as BatchSubmittedData));
    },
  });

  // ---------- scheduler: hand-overs that ended, and deadlines that passed ----------
  // Every replica runs it; SKIP LOCKED means each overdue case is handled by exactly one of them.
  const scheduler = startLoop(
    'sla',
    envInt('SCHEDULER_INTERVAL_MS', 2000),
    async () => {
      const expired = await db
        .select({ id: delegations.id })
        .from(delegations)
        .where(and(sql`${delegations.endedAt} is null`, sql`${delegations.endsAt} <= now()`))
        .limit(25);
      for (const d of expired) await db.transaction((tx) => endDelegation(tx, d.id, 'system:expired'));
      const handled = await db.transaction(async (tx) => {
        const ids = await overdueCaseIds(tx);
        for (const id of ids) {
          const [c] = await tx.select().from(cases).where(eq(cases.id, id));
          if (c) await handleOverdue(tx, c);
        }
        return ids.length;
      });
      if (handled) log.info({ handled }, 'overdue cases handled');
      return expired.length + handled;
    },
    log,
  );

  const port = envInt('PORT', 4003);
  const server = app.listen(port, () => log.info({ port }, 'workflow listening'));
  onShutdown(log, server, [() => scheduler.stop(), () => relay.stop(), () => bus.close(), () => pool.end()]);
}

main().catch((err) => {
  log.fatal({ err: err.message, stack: err.stack }, 'failed to start');
  process.exit(1);
});
