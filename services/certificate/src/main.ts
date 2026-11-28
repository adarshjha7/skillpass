import { fileURLToPath } from 'node:url';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, ilike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ah,
  appendEvent,
  authenticate,
  conflict,
  createApp,
  createDb,
  createLogger,
  env,
  envBool,
  envInt,
  EventBus,
  EventTypes,
  finalizeApp,
  forbidden,
  handleOnce,
  HttpError,
  loadPublicKey,
  metrics,
  notFound,
  onShutdown,
  OutboxRelay,
  parse,
  recordDeadLetter,
  requireRole,
  runMigrations,
  safeEqual,
  sha256Hex,
  startLoop,
  user,
  type AuthUser,
  type BatchApprovedData,
} from '@skillpass/common';
import { certificateFiles, certificates, corrections, issuanceBatches, issuanceJobs } from './schema.js';
import { candidateToken, hashCode, newCertificateNumber, verificationCode } from './ids.js';
import { claimJob, emitCertificateEvent, failJob, links, planIssuance, processJob, SERVICE, type Chaos, type Settings } from './issuance.js';
import { renderCertificatePdf } from './pdf.js';

const log = createLogger(SERVICE);
const NAME_RE = /^[\p{L}][\p{L} .'-]{1,99}$/u;

async function main() {
  const { pool, db } = createDb(env('DATABASE_URL'), 15);
  await runMigrations(pool, db, fileURLToPath(new URL('../drizzle', import.meta.url)), log);
  const bus = await EventBus.connect(env('NATS_URL', 'nats://localhost:4222'), SERVICE, log);
  const relay = new OutboxRelay(db, bus, log);
  relay.start();
  const auth = authenticate(loadPublicKey());

  const settings: Settings = {
    webUrl: env('PUBLIC_WEB_URL', 'http://localhost:8080'),
    linkSecret: env('CANDIDATE_LINK_SECRET', 'dev-candidate-link-secret'),
    codeSecret: env('VERIFY_CODE_SECRET', 'dev-verify-code-secret'),
    leaseSeconds: envInt('ISSUANCE_LEASE_SECONDS', 30),
  };
  const chaos: Chaos = { crashAfterJobs: null };
  const chaosEnabled = envBool('CHAOS_ENABLED', false);
  const workerId = `${hostname()}-${process.pid}`;

  const app = createApp({
    service: SERVICE,
    log,
    ready: async () => ({ db: await pool.query('select 1').then(() => true, () => false), broker: bus.connected }),
  });

  // ---------- candidate (private link, no login) ----------
  const candidateCert = async (id: string, token: unknown) => {
    if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/.test(id) || !safeEqual(token, candidateToken(settings.linkSecret, id))) {
      throw notFound('Certificate not found'); // same answer for wrong token and unknown id: nothing to probe
    }
    const [c] = await db.select().from(certificates).where(eq(certificates.id, id));
    if (!c) throw notFound('Certificate not found');
    return c;
  };

  app.get(
    '/candidate/certificates/:id',
    ah(async (req, res) => {
      const c = await candidateCert(req.params.id!, req.query.t);
      const [replacement] = c.replacedById ? await db.select().from(certificates).where(eq(certificates.id, c.replacedById)) : [];
      const pending = await db.select().from(corrections).where(eq(corrections.certificateId, c.id)).orderBy(desc(corrections.createdAt));
      res.json({
        id: c.id,
        number: c.number,
        status: c.status,
        candidateName: c.candidateName,
        enrolmentNo: c.enrolmentNo,
        courseName: c.courseName,
        centreName: c.centreName,
        issuedAt: c.issuedAt,
        revokedAt: c.revokedAt,
        revokeReason: c.revokeReason,
        verifyUrl: links(settings, c).verifyUrl,
        pdfLink: links(settings, c).pdfLink,
        replacedBy: replacement ? { number: replacement.number, link: links(settings, replacement).candidateLink } : null,
        corrections: pending.map((p) => ({ id: p.id, requestedName: p.requestedName, status: p.status, decisionNote: p.decisionNote, createdAt: p.createdAt })),
      });
    }),
  );

  app.get(
    '/candidate/certificates/:id/pdf',
    ah(async (req, res) => {
      const c = await candidateCert(req.params.id!, req.query.t);
      const [f] = await db.select().from(certificateFiles).where(eq(certificateFiles.certificateId, c.id));
      if (!f) throw notFound('File not found');
      res.setHeader('content-type', 'application/pdf');
      res.setHeader('content-disposition', `inline; filename="${c.number}.pdf"`);
      res.setHeader('cache-control', 'private, no-store');
      res.send(f.pdf);
    }),
  );

  app.post(
    '/candidate/certificates/:id/corrections',
    ah(async (req, res) => {
      const c = await candidateCert(req.params.id!, req.query.t);
      const body = parse(
        z.object({
          requestedName: z.string().trim().regex(NAME_RE, 'Name may contain only letters, spaces, dots, apostrophes and dashes'),
          reason: z.string().trim().min(5).max(500),
        }),
        req.body,
      );
      if (c.status !== 'VALID') throw conflict(`This certificate is ${c.status}; corrections can only be requested for a valid certificate`);
      if (body.requestedName === c.candidateName) throw conflict('The requested name is the same as the current name');
      const row = await db.transaction(async (tx) => {
        const [r] = await tx
          .insert(corrections)
          .values({ certificateId: c.id, currentName: c.candidateName, requestedName: body.requestedName, reason: body.reason })
          .onConflictDoNothing()
          .returning();
        if (!r) throw conflict('A correction request is already pending for this certificate');
        await appendEvent(tx, SERVICE, {
          type: EventTypes.CorrectionRequested,
          aggregate: { type: 'correction', id: r.id, version: 1 },
          refs: { certificateId: c.id, certificateNumber: c.number, correctionId: r.id, batchId: c.batchId },
          scope: { centreId: c.centreId, districtId: c.districtId },
          data: { correctionId: r.id, certificateId: c.id, number: c.number, currentName: c.candidateName, requestedName: body.requestedName, reason: body.reason },
        });
        return r;
      });
      res.status(201).json(row);
    }),
  );

  // ---------- staff ----------
  const scoped = (u: AuthUser) =>
    u.role === 'CENTRE' ? eq(certificates.centreId, u.centreId ?? '-') : u.role === 'DISTRICT_OFFICER' ? eq(certificates.districtId, u.districtId ?? '-') : undefined;
  const publicView = (c: typeof certificates.$inferSelect, u: AuthUser) => ({
    ...c,
    phone: u.role === 'STATE' ? c.phone : c.phone.replace(/\d(?=\d{2})/g, '•'),
    verificationCodeHash: undefined,
  });

  app.get(
    '/certificates',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const q = typeof req.query.q === 'string' && req.query.q.trim() ? `%${req.query.q.trim()}%` : null;
      const rows = await db
        .select()
        .from(certificates)
        .where(
          and(
            scoped(u),
            typeof req.query.batchId === 'string' ? eq(certificates.batchId, req.query.batchId) : undefined,
            typeof req.query.status === 'string' ? eq(certificates.status, req.query.status) : undefined,
            q ? or(ilike(certificates.number, q), ilike(certificates.candidateName, q), ilike(certificates.enrolmentNo, q)) : undefined,
          ),
        )
        .orderBy(desc(certificates.issuedAt))
        .limit(Math.min(Number(req.query.limit) || 200, 1000));
      res.json(rows.map((c) => publicView(c, u)));
    }),
  );

  app.get(
    '/certificates/:id',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const [c] = await db.select().from(certificates).where(and(eq(certificates.id, req.params.id!), scoped(u)));
      if (!c) throw notFound('Certificate not found');
      res.json(publicView(c, u));
    }),
  );

  app.get(
    '/issuance/:batchId',
    auth,
    ah(async (req, res) => {
      const [b] = await db.select().from(issuanceBatches).where(eq(issuanceBatches.batchId, req.params.batchId!));
      const counts = await db.execute(sql`
        select status, count(*)::int as n from issuance_jobs where batch_id = ${req.params.batchId!} group by status`);
      res.json({ batch: b ?? null, jobs: Object.fromEntries((counts.rows as Array<{ status: string; n: number }>).map((r) => [r.status, r.n])) });
    }),
  );

  /** Cancel a certificate. Takes effect for verification as soon as the event is projected (seconds). */
  app.post(
    '/certificates/:id/revoke',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const body = parse(z.object({ reason: z.string().trim().min(5).max(500) }), req.body);
      const u = user(req);
      const row = await db.transaction(async (tx) => {
        const [c] = await tx.select().from(certificates).where(eq(certificates.id, req.params.id!)).for('update');
        if (!c) throw notFound('Certificate not found');
        if (c.status !== 'VALID') throw conflict(`Certificate is already ${c.status}`);
        const [r] = await tx
          .update(certificates)
          .set({ status: 'REVOKED', revokedAt: new Date(), revokedBy: u.id, revokeReason: body.reason, version: c.version + 1 })
          .where(eq(certificates.id, c.id))
          .returning();
        await emitCertificateEvent(tx, settings, r!, EventTypes.CertificateRevoked, body.reason, { id: u.id, name: u.name, role: u.role });
        return r!;
      });
      res.json(publicView(row, u));
    }),
  );

  app.get(
    '/corrections',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const rows = await db
        .select({ c: corrections, number: certificates.number, courseName: certificates.courseName, enrolmentNo: certificates.enrolmentNo })
        .from(corrections)
        .innerJoin(certificates, eq(certificates.id, corrections.certificateId))
        .where(status ? eq(corrections.status, status) : undefined)
        .orderBy(desc(corrections.createdAt))
        .limit(200);
      res.json(rows.map((r) => ({ ...r.c, number: r.number, courseName: r.courseName, enrolmentNo: r.enrolmentNo })));
    }),
  );

  /**
   * Approve a name correction: in one transaction the old certificate becomes REPLACED (pointing to the
   * new one) and a new VALID certificate with a new number is issued. Both events are written atomically.
   */
  app.post(
    '/corrections/:id/approve',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const body = parse(z.object({ note: z.string().max(500).optional() }), req.body ?? {});
      const u = user(req);
      const actor = { id: u.id, name: u.name, role: u.role };
      const newId = randomUUID();
      const number = newCertificateNumber();
      const out = await db.transaction(async (tx) => {
        const [corr] = await tx.select().from(corrections).where(eq(corrections.id, req.params.id!)).for('update');
        if (!corr) throw notFound('Correction not found');
        if (corr.status !== 'PENDING') throw conflict(`Correction is already ${corr.status}`);
        const [old] = await tx.select().from(certificates).where(eq(certificates.id, corr.certificateId)).for('update');
        if (!old || old.status !== 'VALID') throw conflict(`Certificate is ${old?.status ?? 'missing'}; cannot correct it`);
        const issuedAt = new Date();
        const code = verificationCode(settings.codeSecret, number);
        const pdf = await renderCertificatePdf({
          number,
          candidateName: corr.requestedName,
          enrolmentNo: old.enrolmentNo,
          courseName: old.courseName,
          centreName: old.centreName,
          issuedAt,
          verifyUrl: links(settings, { id: newId, number }).verifyUrl,
          replacesNumber: old.number,
        });
        // order matters: retire the old one first so "one valid per course" holds at every statement
        const [oldRow] = await tx
          .update(certificates)
          .set({ status: 'REPLACED', replacedById: newId, version: old.version + 1 })
          .where(eq(certificates.id, old.id))
          .returning();
        const { id: _id, number: _n, version: _v, replacedById: _r, revokedAt: _ra, revokedBy: _rb, revokeReason: _rr, ...rest } = old;
        const [fresh] = await tx
          .insert(certificates)
          .values({ ...rest, id: newId, number, candidateName: corr.requestedName, status: 'VALID', replacesId: old.id, issuedAt, verificationCodeHash: hashCode(code), version: 1 })
          .returning();
        await tx.insert(certificateFiles).values({ certificateId: newId, pdf, sha256: sha256Hex(pdf) });
        await tx
          .update(corrections)
          .set({ status: 'APPROVED', decidedBy: u.id, decidedByName: u.name, decidedAt: new Date(), decisionNote: body.note, newCertificateId: newId })
          .where(eq(corrections.id, corr.id));
        await emitCertificateEvent(tx, settings, oldRow!, EventTypes.CertificateReplaced, `Name corrected: ${corr.currentName} -> ${corr.requestedName}`, actor);
        await emitCertificateEvent(tx, settings, fresh!, EventTypes.CertificateIssued, 'CORRECTION', actor);
        await appendEvent(tx, SERVICE, {
          type: EventTypes.CorrectionApproved,
          aggregate: { type: 'correction', id: corr.id, version: 2 },
          refs: { certificateId: old.id, certificateNumber: old.number, correctionId: corr.id, batchId: old.batchId },
          scope: { centreId: old.centreId, districtId: old.districtId },
          actor,
          data: { correctionId: corr.id, oldCertificateId: old.id, oldNumber: old.number, newCertificateId: newId, newNumber: number, from: corr.currentName, to: corr.requestedName },
        });
        return { oldNumber: old.number, newNumber: number, newCertificateId: newId };
      });
      res.json(out);
    }),
  );

  app.post(
    '/corrections/:id/reject',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const body = parse(z.object({ note: z.string().trim().min(5).max(500) }), req.body);
      const u = user(req);
      await db.transaction(async (tx) => {
        const [corr] = await tx.select().from(corrections).where(eq(corrections.id, req.params.id!)).for('update');
        if (!corr) throw notFound('Correction not found');
        if (corr.status !== 'PENDING') throw conflict(`Correction is already ${corr.status}`);
        const [c] = await tx.select().from(certificates).where(eq(certificates.id, corr.certificateId));
        await tx.update(corrections).set({ status: 'REJECTED', decidedBy: u.id, decidedByName: u.name, decidedAt: new Date(), decisionNote: body.note }).where(eq(corrections.id, corr.id));
        await appendEvent(tx, SERVICE, {
          type: EventTypes.CorrectionRejected,
          aggregate: { type: 'correction', id: corr.id, version: 2 },
          refs: { certificateId: corr.certificateId, correctionId: corr.id, batchId: c?.batchId },
          scope: { centreId: c?.centreId, districtId: c?.districtId },
          actor: { id: u.id, name: u.name, role: u.role },
          data: { correctionId: corr.id, certificateId: corr.certificateId, note: body.note },
        });
      });
      res.json({ status: 'REJECTED' });
    }),
  );

  // ---------- internal (not routed by the gateway) ----------
  app.post(
    '/internal/chaos',
    ah(async (req, res) => {
      if (!chaosEnabled) throw forbidden('Chaos endpoints are disabled');
      const body = parse(z.object({ crashAfterJobs: z.number().int().min(0).nullable() }), req.body);
      chaos.crashAfterJobs = body.crashAfterJobs;
      processedSinceChaos = 0;
      log.warn({ chaos }, 'chaos configured');
      res.json(chaos);
    }),
  );
  app.get(
    '/internal/stats',
    ah(async (_req, res) => {
      const r = await db.execute(sql`select status, count(*)::int as n from issuance_jobs group by status`);
      res.json({ jobs: r.rows, outboxPending: await relay.pending() });
    }),
  );

  finalizeApp(app, log);

  // ---------- consumer: approvals become issuance jobs ----------
  const CONSUMER = 'certificate-issuance';
  await bus.subscribe({
    durable: CONSUMER,
    subjects: ['sp.batch.approved'],
    onDeadLetter: (e, err, n) => recordDeadLetter(db, CONSUMER, e, err.message, n),
    handler: async (e) => {
      await handleOnce(db, CONSUMER, e.id, async (tx) => {
        const planned = await planIssuance(tx, e.id, e.data as unknown as BatchApprovedData);
        log.info({ batchId: (e.data as unknown as BatchApprovedData).batchId, planned }, 'issuance planned');
      });
    },
  });

  // ---------- workers ----------
  let processedSinceChaos = 0;
  const concurrency = envInt('ISSUANCE_CONCURRENCY', 4);
  const workers = Array.from({ length: concurrency }, (_, i) =>
    startLoop(
      `issuance-${i}`,
      500,
      async () => {
        const job = await claimJob(db, workerId, settings.leaseSeconds);
        if (!job) return 0;
        try {
          await processJob(db, settings, job, log, () => {
            if (chaos.crashAfterJobs !== null && processedSinceChaos >= chaos.crashAfterJobs) {
              log.fatal({ jobId: job.id, processedSinceChaos }, 'CHAOS: crashing mid-batch (job leased, not committed)');
              process.exit(137);
            }
          });
          processedSinceChaos++;
        } catch (err) {
          log.warn({ jobId: job.id, err: (err as Error).message }, 'issuance job failed; will retry');
          await failJob(db, job, err as Error);
        }
        return 1;
      },
      log,
    ),
  );

  metricsGauges(db);
  const port = envInt('PORT', 4004);
  const server = app.listen(port, () => log.info({ port, workerId }, 'certificate service listening'));
  onShutdown(log, server, [() => workers.forEach((w) => w.stop()), () => relay.stop(), () => bus.close(), () => pool.end()]);
}

function metricsGauges(db: ReturnType<typeof createDb>['db']) {
  metrics.gauge('issuance_jobs_pending', 'Certificates waiting to be generated', async () => {
    const r = await db.execute(sql`select count(*)::int as n from issuance_jobs where status = 'PENDING'`);
    return (r.rows[0] as { n: number }).n;
  });
}

main().catch((err) => {
  if (err instanceof HttpError) log.error(err.message);
  log.fatal({ err: err.message, stack: err.stack }, 'failed to start');
  process.exit(1);
});
