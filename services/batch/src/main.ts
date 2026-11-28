import { fileURLToPath } from 'node:url';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import multer from 'multer';
import { z } from 'zod';
import {
  ah,
  appendEvent,
  authenticate,
  badRequest,
  conflict,
  createApp,
  createDb,
  createLogger,
  env,
  envInt,
  EventBus,
  EventTypes,
  finalizeApp,
  forbidden,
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
  user,
  type AuthUser,
  type BatchSubmittedData,
  type CaseEventData,
  type Tx,
} from '@skillpass/common';
import { batches, candidates, courses, evaluations, ruleVersions } from './schema.js';
import { evaluate, RuleSetSchema } from './rules.js';
import { readSpreadsheet, validateRows, type ValidCandidate } from './upload.js';
import { seedCourses } from './seed.js';

const SERVICE = 'batch';
const log = createLogger(SERVICE);
const EDITABLE = ['DRAFT', 'RETURNED'];

async function main() {
  const { pool, db } = createDb(env('DATABASE_URL'));
  await runMigrations(pool, db, fileURLToPath(new URL('../drizzle', import.meta.url)), log);
  await seedCourses(db);
  const bus = await EventBus.connect(env('NATS_URL', 'nats://localhost:4222'), SERVICE, log);
  const relay = new OutboxRelay(db, bus, log);
  relay.start();
  const publicKey = loadPublicKey();

  // ---------- helpers ----------
  const currentRule = async (tx: Tx | typeof db, courseCode: string) => {
    const [rule] = await tx.select().from(ruleVersions).where(eq(ruleVersions.courseCode, courseCode)).orderBy(desc(ruleVersions.version)).limit(1);
    if (!rule) throw notFound(`No rules for course ${courseCode}`);
    return rule;
  };

  const canSee = (u: AuthUser, b: { centreId: string; districtId: string }) =>
    u.role === 'STATE' || u.role === 'QUALITY' || (u.role === 'CENTRE' && u.centreId === b.centreId) || (u.role === 'DISTRICT_OFFICER' && u.districtId === b.districtId);

  /** Lock the batch row for the rest of the transaction and check the caller may edit it. */
  const lockEditable = async (tx: Tx, batchId: string, u: AuthUser) => {
    const [b] = await tx.select().from(batches).where(eq(batches.id, batchId)).for('update');
    if (!b) throw notFound('Batch not found');
    if (u.role !== 'CENTRE' || u.centreId !== b.centreId) throw forbidden('Only the centre that owns this batch can change it');
    if (!EDITABLE.includes(b.status)) throw conflict(`Batch is ${b.status}; it can only be changed while DRAFT or RETURNED`);
    return b;
  };

  const getCourse = async (code: string) => {
    const [c] = await db.select().from(courses).where(eq(courses.code, code));
    if (!c) throw notFound(`Unknown course ${code}`);
    return c;
  };

  /** All-or-nothing insert of already-validated candidates. */
  const saveCandidates = async (batchId: string, u: AuthUser, rows: Array<Record<string, string>>, mode: 'append' | 'replace') => {
    return db.transaction(async (tx) => {
      const b = await lockEditable(tx, batchId, u);
      const course = await getCourse(b.courseCode);
      const existing = mode === 'append' ? await tx.select({ e: candidates.enrolmentNo }).from(candidates).where(eq(candidates.batchId, batchId)) : [];
      const { valid, errors } = validateRows(rows, course, new Set(existing.map((r) => r.e)));
      if (errors.length) {
        throw new HttpError(422, 'INVALID_ROWS', `${errors.length} problem(s) found; nothing was saved. Fix the rows and upload again.`, { errors, validRows: valid.length });
      }
      if (mode === 'replace') await tx.delete(candidates).where(eq(candidates.batchId, batchId));
      await insertCandidates(tx, batchId, valid);
      await tx.update(batches).set({ updatedAt: new Date() }).where(eq(batches.id, batchId));
      return valid.length;
    });
  };

  const insertCandidates = async (tx: Tx, batchId: string, valid: ValidCandidate[]) => {
    for (let i = 0; i < valid.length; i += 500) {
      await tx.insert(candidates).values(
        valid.slice(i, i + 500).map((v) => ({
          batchId,
          enrolmentNo: v.enrolmentNo,
          name: v.name,
          phone: v.phone,
          attendancePct: v.attendancePct,
          theoryMarks: v.theoryMarks,
          practicalMarks: v.practicalMarks,
          sourceRow: v.row,
        })),
      );
    }
  };

  const preview = async (batchId: string) => {
    const [b] = await db.select().from(batches).where(eq(batches.id, batchId));
    if (!b) throw notFound('Batch not found');
    const course = await getCourse(b.courseCode);
    const rule = await currentRule(db, b.courseCode);
    const list = await db.select().from(candidates).where(eq(candidates.batchId, batchId)).orderBy(asc(candidates.sourceRow), asc(candidates.enrolmentNo));
    const results = list.map((c) => ({ candidate: c, ...evaluate(c, rule.criteria, course) }));
    return { rule: { id: rule.id, version: rule.version, criteria: rule.criteria }, results };
  };

  // ---------- HTTP ----------
  const app = createApp({
    service: SERVICE,
    log,
    ready: async () => ({ db: await pool.query('select 1').then(() => true, () => false), broker: bus.connected }),
  });
  const auth = authenticate(publicKey);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

  app.get(
    '/courses',
    auth,
    ah(async (_req, res) => {
      const list = await db.select().from(courses).orderBy(asc(courses.code));
      const out = [];
      for (const c of list) out.push({ ...c, currentRule: await currentRule(db, c.code) });
      res.json(out);
    }),
  );

  app.get(
    '/courses/:code/rules',
    auth,
    ah(async (req, res) => {
      await getCourse(req.params.code!);
      res.json(await db.select().from(ruleVersions).where(eq(ruleVersions.courseCode, req.params.code!)).orderBy(desc(ruleVersions.version)));
    }),
  );

  /** Publish a new rule version. Batches already submitted keep the version they were judged by. */
  app.post(
    '/courses/:code/rules',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const body = parse(RuleSetSchema, req.body);
      const u = user(req);
      const created = await db.transaction(async (tx) => {
        // lock the course row so two simultaneous edits get versions n+1 and n+2, never both n+1
        const [course] = await tx.select().from(courses).where(eq(courses.code, req.params.code!)).for('update');
        if (!course) throw notFound('Unknown course');
        const latest = await currentRule(tx, course.code);
        const [row] = await tx
          .insert(ruleVersions)
          .values({ courseCode: course.code, version: latest.version + 1, criteria: body.criteria, note: body.note, createdBy: u.id, createdByName: u.name })
          .returning();
        await appendEvent(tx, SERVICE, {
          type: EventTypes.CourseRulesPublished,
          aggregate: { type: 'course', id: course.code, version: row!.version },
          refs: { courseCode: course.code },
          actor: { id: u.id, name: u.name, role: u.role },
          data: { courseCode: course.code, ruleVersionId: row!.id, version: row!.version, previousVersion: latest.version, criteria: body.criteria, note: body.note },
        });
        return row!;
      });
      res.status(201).json(created);
    }),
  );

  app.post(
    '/batches',
    auth,
    requireRole('CENTRE'),
    ah(async (req, res) => {
      const body = parse(z.object({ courseCode: z.string().min(1), title: z.string().min(2).max(120) }), req.body);
      const u = user(req);
      await getCourse(body.courseCode);
      if (!u.centreId || !u.districtId) throw forbidden('Account is not linked to a centre');
      const [b] = await db
        .insert(batches)
        .values({ title: body.title, courseCode: body.courseCode, centreId: u.centreId, centreName: u.centreName ?? u.name, districtId: u.districtId, createdBy: u.id })
        .returning();
      res.status(201).json(b);
    }),
  );

  app.get(
    '/batches',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const where =
        u.role === 'CENTRE' ? eq(batches.centreId, u.centreId ?? '-') : u.role === 'DISTRICT_OFFICER' ? eq(batches.districtId, u.districtId ?? '-') : undefined;
      const rows = await db
        .select({
          batch: batches,
          candidateCount: sql<number>`(select count(*)::int from candidates c where c.batch_id = "batches"."id")`,
        })
        .from(batches)
        .where(where)
        .orderBy(desc(batches.updatedAt))
        .limit(200);
      res.json(rows.map((r) => ({ ...r.batch, candidateCount: r.candidateCount })));
    }),
  );

  app.get(
    '/batches/:id',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const [b] = await db.select().from(batches).where(eq(batches.id, req.params.id!));
      if (!b || !canSee(u, b)) throw notFound('Batch not found');
      const course = await getCourse(b.courseCode);
      const list = await db.select().from(candidates).where(eq(candidates.batchId, b.id)).orderBy(asc(candidates.sourceRow), asc(candidates.enrolmentNo));
      const evals = b.revision > 0 ? await db.select().from(evaluations).where(and(eq(evaluations.batchId, b.id), eq(evaluations.revision, b.revision))) : [];
      const byCandidate = new Map(evals.map((e) => [e.candidateId, e]));
      res.json({ ...b, course, candidates: list.map((c) => ({ ...c, evaluation: byCandidate.get(c.id) ?? null })) });
    }),
  );

  /** Who qualifies and why, under the rule version that applies right now. */
  app.get(
    '/batches/:id/evaluation',
    auth,
    ah(async (req, res) => {
      const u = user(req);
      const [b] = await db.select().from(batches).where(eq(batches.id, req.params.id!));
      if (!b || !canSee(u, b)) throw notFound('Batch not found');
      res.json(await preview(b.id));
    }),
  );

  app.post(
    '/batches/:id/candidates/upload',
    auth,
    requireRole('CENTRE'),
    upload.single('file'),
    ah(async (req, res) => {
      if (!req.file) throw badRequest('Attach the spreadsheet as multipart field "file" (.csv or .xlsx)');
      if (!/\.(csv|xlsx)$/i.test(req.file.originalname)) throw badRequest('Only .csv and .xlsx files are accepted');
      const mode = req.query.mode === 'replace' ? 'replace' : 'append';
      const { rows, headerErrors } = await readSpreadsheet(req.file.buffer, req.file.originalname).catch(() => ({
        rows: [],
        headerErrors: [{ row: 1, message: 'The file could not be read as a spreadsheet' }],
      }));
      if (headerErrors.length) throw new HttpError(422, 'INVALID_ROWS', 'The file could not be used; nothing was saved.', { errors: headerErrors, validRows: 0 });
      const inserted = await saveCandidates(req.params.id!, user(req), rows, mode);
      res.json({ inserted, mode });
    }),
  );

  const CandidateInput = z.object({
    enrolmentNo: z.string(),
    name: z.string(),
    phone: z.string(),
    attendancePct: z.union([z.number(), z.string()]),
    theoryMarks: z.union([z.number(), z.string(), z.null()]).optional(),
    practicalMarks: z.union([z.number(), z.string(), z.null()]).optional(),
  });
  const toRecord = (c: z.infer<typeof CandidateInput>, i: number): Record<string, string> => ({
    __row: String(i + 2),
    enrolmentNo: c.enrolmentNo,
    name: c.name,
    phone: c.phone,
    attendancePct: String(c.attendancePct),
    theoryMarks: c.theoryMarks === null || c.theoryMarks === undefined ? '' : String(c.theoryMarks),
    practicalMarks: c.practicalMarks === null || c.practicalMarks === undefined ? '' : String(c.practicalMarks),
  });

  /** JSON equivalent of the spreadsheet upload (same validation, same all-or-nothing rule). */
  app.post(
    '/batches/:id/candidates',
    auth,
    requireRole('CENTRE'),
    ah(async (req, res) => {
      const body = parse(z.object({ mode: z.enum(['append', 'replace']).default('append'), candidates: z.array(CandidateInput).max(2000) }), req.body);
      const inserted = await saveCandidates(req.params.id!, user(req), body.candidates.map(toRecord), body.mode);
      res.json({ inserted, mode: body.mode });
    }),
  );

  /** Fix a single candidate's row (e.g. after a send-back). */
  app.patch(
    '/batches/:id/candidates/:cid',
    auth,
    requireRole('CENTRE'),
    ah(async (req, res) => {
      const input = parse(CandidateInput.partial(), req.body);
      const updated = await db.transaction(async (tx) => {
        const b = await lockEditable(tx, req.params.id!, user(req));
        const [c] = await tx.select().from(candidates).where(and(eq(candidates.id, req.params.cid!), eq(candidates.batchId, b.id)));
        if (!c) throw notFound('Candidate not found');
        const course = await getCourse(b.courseCode);
        const others = await tx.select({ e: candidates.enrolmentNo }).from(candidates).where(eq(candidates.batchId, b.id));
        const merged = toRecord(
          {
            enrolmentNo: input.enrolmentNo ?? c.enrolmentNo,
            name: input.name ?? c.name,
            phone: input.phone ?? c.phone,
            attendancePct: input.attendancePct ?? c.attendancePct,
            theoryMarks: input.theoryMarks !== undefined ? input.theoryMarks : c.theoryMarks,
            practicalMarks: input.practicalMarks !== undefined ? input.practicalMarks : c.practicalMarks,
          },
          (c.sourceRow ?? 2) - 2,
        );
        const { valid, errors } = validateRows([merged], course, new Set(others.map((o) => o.e).filter((e) => e !== c.enrolmentNo)));
        if (errors.length) throw new HttpError(422, 'INVALID_ROWS', 'Candidate is invalid; nothing was saved.', { errors });
        const v = valid[0]!;
        const [row] = await tx
          .update(candidates)
          .set({ enrolmentNo: v.enrolmentNo, name: v.name, phone: v.phone, attendancePct: v.attendancePct, theoryMarks: v.theoryMarks, practicalMarks: v.practicalMarks })
          .where(eq(candidates.id, c.id))
          .returning();
        return row;
      });
      res.json(updated);
    }),
  );

  app.delete(
    '/batches/:id/candidates/:cid',
    auth,
    requireRole('CENTRE'),
    ah(async (req, res) => {
      await db.transaction(async (tx) => {
        const b = await lockEditable(tx, req.params.id!, user(req));
        const del = await tx.delete(candidates).where(and(eq(candidates.id, req.params.cid!), eq(candidates.batchId, b.id))).returning();
        if (!del.length) throw notFound('Candidate not found');
      });
      res.status(204).end();
    }),
  );

  /**
   * Submit for approval. In one transaction: lock the batch, judge every candidate against the rule
   * version in force *now*, record each decision with that version, bump the revision and write the
   * batch.submitted event. A second click finds the batch no longer editable and gets 409.
   */
  app.post(
    '/batches/:id/submit',
    auth,
    requireRole('CENTRE'),
    ah(async (req, res) => {
      const u = user(req);
      const result = await db.transaction(async (tx) => {
        const b = await lockEditable(tx, req.params.id!, u);
        const course = await getCourse(b.courseCode);
        const list = await tx.select().from(candidates).where(eq(candidates.batchId, b.id)).orderBy(asc(candidates.sourceRow));
        if (list.length === 0) throw conflict('Add candidates before submitting');
        const rule = await currentRule(tx, b.courseCode);
        const revision = b.revision + 1;
        const decisions = list.map((c) => ({ c, ...evaluate(c, rule.criteria, course) }));
        await tx.insert(evaluations).values(
          decisions.map((d) => ({ batchId: b.id, revision, candidateId: d.c.id, ruleVersionId: rule.id, ruleVersion: rule.version, qualified: d.qualified, results: d.results })),
        );
        const [updated] = await tx
          .update(batches)
          .set({ status: 'SUBMITTED', stage: null, revision, submittedRuleVersionId: rule.id, submittedRuleVersion: rule.version, lastReason: null, updatedAt: new Date() })
          .where(eq(batches.id, b.id))
          .returning();
        const data: BatchSubmittedData = {
          batchId: b.id,
          revision,
          title: b.title,
          centreId: b.centreId,
          centreName: b.centreName,
          districtId: b.districtId,
          course: { code: course.code, name: course.name },
          ruleVersion: { id: rule.id, version: rule.version },
          candidates: decisions.map((d) => ({
            candidateId: d.c.id,
            enrolmentNo: d.c.enrolmentNo,
            name: d.c.name,
            phone: d.c.phone,
            attendancePct: d.c.attendancePct,
            theoryMarks: d.c.theoryMarks,
            practicalMarks: d.c.practicalMarks,
            qualified: d.qualified,
            reasons: d.reasons,
          })),
          summary: { total: decisions.length, qualified: decisions.filter((d) => d.qualified).length },
          submittedBy: u.id,
        };
        await appendEvent(tx, SERVICE, {
          type: EventTypes.BatchSubmitted,
          aggregate: { type: 'batch', id: b.id, version: revision },
          refs: { batchId: b.id, courseCode: course.code },
          scope: { centreId: b.centreId, districtId: b.districtId },
          actor: { id: u.id, name: u.name, role: u.role },
          data,
        });
        return { batch: updated, summary: data.summary, ruleVersion: rule.version };
      });
      res.json(result);
    }),
  );

  finalizeApp(app, log);

  // ---------- consumers: keep the centre's view of where its batch is ----------
  const CONSUMER = 'batch-status';
  await bus.subscribe({
    durable: CONSUMER,
    subjects: ['sp.review.started', 'sp.review.stage.advanced', 'sp.batch.returned', 'sp.batch.rejected', 'sp.batch.approved', 'sp.batch.certified'],
    onDeadLetter: (e, err, n) => recordDeadLetter(db, CONSUMER, e, err.message, n),
    handler: async (event) => {
      await handleOnce(db, CONSUMER, event.id, async (tx) => {
        if (event.type === EventTypes.BatchCertified) {
          const d = event.data as { batchId: string };
          await tx.update(batches).set({ status: 'CERTIFIED', updatedAt: new Date() }).where(and(eq(batches.id, d.batchId), inArray(batches.status, ['APPROVED', 'CERTIFIED'])));
          return;
        }
        const d = event.data as CaseEventData & { reason?: string; to?: string };
        const patch: Partial<typeof batches.$inferInsert> = { workflowVersion: d.caseVersion, updatedAt: new Date() };
        switch (event.type) {
          case EventTypes.ReviewStarted:
            Object.assign(patch, { status: 'IN_REVIEW', stage: d.stage });
            break;
          case EventTypes.ReviewStageAdvanced:
            Object.assign(patch, { status: 'IN_REVIEW', stage: d.to });
            break;
          case EventTypes.BatchReturned:
            Object.assign(patch, { status: 'RETURNED', stage: null, lastReason: d.reason });
            break;
          case EventTypes.BatchRejected:
            Object.assign(patch, { status: 'REJECTED', stage: null, lastReason: d.reason });
            break;
          case EventTypes.BatchApproved:
            Object.assign(patch, { status: 'APPROVED', stage: null });
            break;
        }
        // Version guard: a late or duplicated workflow event can never move the batch backwards.
        // Also never overwrite a newer local submission with news about an older revision.
        await tx
          .update(batches)
          .set(patch)
          .where(and(eq(batches.id, d.batchId), sql`${batches.workflowVersion} < ${d.caseVersion}`, eq(batches.revision, d.revision)));
      });
    },
  });

  const port = envInt('PORT', 4002);
  const server = app.listen(port, () => log.info({ port }, 'batch service listening'));
  onShutdown(log, server, [() => relay.stop(), () => bus.close(), () => pool.end()]);
}

main().catch((err) => {
  log.fatal({ err: err.message, stack: err.stack }, 'failed to start');
  process.exit(1);
});
