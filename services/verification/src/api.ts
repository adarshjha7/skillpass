import type { Redis } from 'ioredis';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ah,
  authenticate,
  conflict,
  createApp,
  envInt,
  EventBus,
  finalizeApp,
  HttpError,
  notFound,
  parse,
  randomToken,
  requireRole,
  sha256Hex,
  type CertificateSnapshot,
  type Db,
  type Logger,
} from '@skillpass/common';
import { partnerChecks, partners, webhookDeliveries } from './schema.js';
import { applySnapshot, CERT_SUBJECTS, readRows, type CertCache, type ViewRow } from './projection.js';
import { partnerAnswer, publicAnswer } from './answer.js';
import { RateLimiter } from './ratelimit.js';

const NUMBER_RE = /^SP-\d{4}-[0-9A-Z]{8}$/;
export const MAX_BULK = 1000;

interface Deps {
  log: Logger;
  publicDb: Db;
  partnerDb: Db;
  adminDb: Db;
  redis: Redis;
  cache: CertCache;
  bus: () => EventBus | null;
  publicKey: string;
  chaosEnabled: boolean;
  ready: () => Promise<Record<string, boolean>>;
}

export function buildApi(d: Deps) {
  const { log, publicDb, partnerDb, adminDb, cache } = d;
  const busOrFail = () => {
    const b = d.bus();
    if (!b) throw new HttpError(503, 'BROKER_UNAVAILABLE', 'Event stream not reachable; rebuild is not possible right now');
    return b;
  };
  const app = createApp({ service: 'verification', log, ready: d.ready, jsonLimit: '256kb' });
  const limiter = new RateLimiter(d.redis);
  const auth = authenticate(d.publicKey);

  /** Cache first, then Postgres. If both fail we say "try again" — never guess "valid". */
  async function lookup(db: Db, numbers: string[], preferDb: boolean): Promise<{ rows: Map<string, ViewRow | null>; degraded: boolean }> {
    const rows = new Map<string, ViewRow | null>();
    let missing = numbers;
    if (!preferDb) {
      try {
        const cached = await cache.get(numbers);
        cached.forEach((v, k) => rows.set(k, v));
        missing = numbers.filter((n) => !cached.has(n));
      } catch {
        /* Redis trouble: go to the database */
      }
    }
    if (!missing.length) return { rows, degraded: false };
    try {
      const found = await readRows(db, missing);
      for (const n of missing) {
        const r = found.get(n) ?? null;
        rows.set(n, r);
        if (r) void cache.put(r).catch(() => undefined);
        else void cache.putMissing(n).catch(() => undefined);
      }
      return { rows, degraded: false };
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'database unavailable for verification; trying cache');
      if (preferDb) {
        try {
          const cached = await cache.get(missing);
          cached.forEach((v, k) => rows.set(k, v));
          if (missing.every((n) => cached.has(n))) return { rows, degraded: true };
        } catch {
          /* both down */
        }
      }
      throw new HttpError(503, 'TEMPORARILY_UNAVAILABLE', 'Verification is temporarily unavailable. Please retry shortly.');
    }
  }

  // ------------------------------------------------------------------ public (no login)
  app.get(
    '/public/certificates/:number',
    ah(async (req, res) => {
      const number = String(req.params.number).trim().toUpperCase();
      const lim = await limiter.take(`ip:${req.ip}`, 60, 2, 1);
      if (!lim.allowed) {
        res.setHeader('retry-after', Math.ceil(lim.retryAfterMs / 1000));
        throw new HttpError(429, 'RATE_LIMITED', 'Too many checks from your network; please wait a moment');
      }
      if (!NUMBER_RE.test(number)) return void res.json(publicAnswer(number, null));
      const { rows } = await lookup(publicDb, [number], false);
      res.setHeader('cache-control', 'no-store');
      res.json({ ...publicAnswer(number, rows.get(number), typeof req.query.code === 'string' ? req.query.code : undefined), checkedAt: new Date().toISOString() });
    }),
  );

  // ------------------------------------------------------------------ partner API
  type PartnerRow = typeof partners.$inferSelect;
  const keyCache = new Map<string, { p: PartnerRow | null; at: number }>();
  const inflight = new Map<string, number>();
  const MAX_INFLIGHT = envInt('PARTNER_MAX_INFLIGHT', 4);

  async function partnerFor(apiKey: string | undefined): Promise<PartnerRow> {
    if (!apiKey || apiKey.length > 200) throw new HttpError(401, 'INVALID_API_KEY', 'Send your key in the X-API-Key header');
    const hash = sha256Hex(apiKey);
    const hit = keyCache.get(hash);
    if (hit && Date.now() - hit.at < 30_000) {
      if (!hit.p) throw new HttpError(401, 'INVALID_API_KEY', 'API key is not valid');
      return hit.p;
    }
    try {
      const [p] = await partnerDb.select().from(partners).where(and(eq(partners.apiKeyHash, hash), eq(partners.active, true)));
      keyCache.set(hash, { p: p ?? null, at: Date.now() });
      if (!p) throw new HttpError(401, 'INVALID_API_KEY', 'API key is not valid');
      return p;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (hit?.p) return hit.p; // DB blip: keep serving known partners
      throw new HttpError(503, 'TEMPORARILY_UNAVAILABLE', 'Please retry shortly');
    }
  }

  /** Remember who checked what BEFORE reading, so a revocation committed after our read is guaranteed to notify them. */
  async function recordChecks(partnerId: string, numbers: string[]) {
    try {
      await partnerDb
        .insert(partnerChecks)
        .values(numbers.map((number) => ({ partnerId, number })))
        .onConflictDoUpdate({ target: [partnerChecks.partnerId, partnerChecks.number], set: { lastCheckedAt: new Date() } });
    } catch {
      // database down: buffer in Redis; the worker drains it and notifies about anything that changed meanwhile
      await d.redis.rpush('pending_checks', ...numbers.map((n) => JSON.stringify({ partnerId, number: n, at: Date.now() }))).catch(() => undefined);
    }
  }

  async function partnerVerify(p: PartnerRow, items: Array<{ number: string; candidateName?: string }>) {
    const lim = await limiter.take(`partner:${p.id}`, p.burst, p.ratePerMinute / 60, items.length);
    if (!lim.allowed) {
      throw new HttpError(429, 'RATE_LIMITED', `Fair-usage limit reached (${p.ratePerMinute} lookups/minute, burst ${p.burst}). Retry after ${Math.ceil(lim.retryAfterMs / 1000)}s.`, {
        retryAfterSeconds: Math.ceil(lim.retryAfterMs / 1000),
      });
    }
    const numbers = [...new Set(items.map((i) => i.number.trim().toUpperCase()).filter((n) => NUMBER_RE.test(n)))];
    await recordChecks(p.id, numbers);
    const { rows, degraded } = await lookup(partnerDb, numbers, true);
    return {
      results: items.map((i) => {
        const n = i.number.trim().toUpperCase();
        return partnerAnswer(n, NUMBER_RE.test(n) ? rows.get(n) : null, i.candidateName);
      }),
      degraded,
      remaining: lim.remaining,
    };
  }

  const withPartner =
    (fn: (p: PartnerRow, req: Parameters<Parameters<typeof ah>[0]>[0], res: Parameters<Parameters<typeof ah>[0]>[1]) => Promise<void>) =>
    ah(async (req, res) => {
      const p = await partnerFor(req.header('x-api-key'));
      // Bulkhead: a partner can only have a few requests in flight per instance, so one noisy partner cannot hog workers.
      const n = inflight.get(p.id) ?? 0;
      if (n >= MAX_INFLIGHT) throw new HttpError(429, 'TOO_MANY_CONCURRENT', `At most ${MAX_INFLIGHT} concurrent requests per key`);
      inflight.set(p.id, n + 1);
      try {
        await fn(p, req, res);
      } finally {
        inflight.set(p.id, (inflight.get(p.id) ?? 1) - 1);
      }
    });

  const BulkBody = z.object({
    certificates: z
      .array(z.object({ number: z.string().min(1).max(40), candidateName: z.string().max(120).optional() }))
      .min(1)
      .max(MAX_BULK, `At most ${MAX_BULK} certificates per request`),
  });

  app.post(
    '/partner/v1/verifications',
    withPartner(async (p, req, res) => {
      const body = parse(BulkBody, req.body);
      const out = await partnerVerify(p, body.certificates);
      res.setHeader('x-ratelimit-remaining', out.remaining);
      if (out.degraded) res.setHeader('x-skillpass-degraded', 'cache');
      res.json({ results: out.results, count: out.results.length, degraded: out.degraded });
    }),
  );

  app.get(
    '/partner/v1/certificates/:number',
    withPartner(async (p, req, res) => {
      const out = await partnerVerify(p, [{ number: String(req.params.number), candidateName: typeof req.query.name === 'string' ? req.query.name : undefined }]);
      res.setHeader('x-ratelimit-remaining', out.remaining);
      res.json(out.results[0]);
    }),
  );

  // ------------------------------------------------------------------ admin (state office)
  app.get(
    '/admin/partners',
    auth,
    requireRole('STATE'),
    ah(async (_req, res) => {
      const rows = await adminDb.select().from(partners).orderBy(partners.name);
      res.json(rows.map(({ apiKeyHash: _h, webhookSecret: _s, ...rest }) => rest));
    }),
  );

  const PartnerBody = z.object({
    name: z.string().trim().min(2).max(100),
    webhookUrl: z.string().url().max(500).optional(),
    ratePerMinute: z.number().int().min(1).max(1_000_000).default(20000),
    burst: z.number().int().min(MAX_BULK).max(1_000_000).default(5000),
  });

  /** Issue an API key + webhook secret. Both are shown exactly once; only the key's hash is stored. */
  app.post(
    '/admin/partners',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const body = parse(PartnerBody, req.body);
      const prefix = randomToken(4).replace(/[-_]/g, 'x').slice(0, 6);
      const apiKey = `spk_${prefix}_${randomToken(24)}`;
      const webhookSecret = `whsec_${randomToken(24)}`;
      const [p] = await adminDb
        .insert(partners)
        .values({ name: body.name, webhookUrl: body.webhookUrl, ratePerMinute: body.ratePerMinute, burst: body.burst, apiKeyHash: sha256Hex(apiKey), apiKeyPrefix: prefix, webhookSecret })
        .onConflictDoNothing()
        .returning();
      if (!p) throw conflict('A partner with this name exists');
      res.status(201).json({ id: p.id, name: p.name, apiKey, webhookSecret, ratePerMinute: p.ratePerMinute, burst: p.burst, webhookUrl: p.webhookUrl, note: 'Store these now: they are not shown again.' });
    }),
  );

  app.post(
    '/admin/partners/:id/rotate-key',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const prefix = randomToken(4).replace(/[-_]/g, 'x').slice(0, 6);
      const apiKey = `spk_${prefix}_${randomToken(24)}`;
      const [p] = await adminDb.update(partners).set({ apiKeyHash: sha256Hex(apiKey), apiKeyPrefix: prefix }).where(eq(partners.id, req.params.id!)).returning();
      if (!p) throw notFound('Partner not found');
      keyCache.clear();
      res.json({ id: p.id, apiKey });
    }),
  );

  app.patch(
    '/admin/partners/:id',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const body = parse(PartnerBody.partial().extend({ active: z.boolean().optional() }), req.body);
      const [p] = await adminDb.update(partners).set(body).where(eq(partners.id, req.params.id!)).returning();
      if (!p) throw notFound('Partner not found');
      keyCache.clear();
      res.json({ id: p.id, name: p.name, active: p.active, ratePerMinute: p.ratePerMinute, burst: p.burst, webhookUrl: p.webhookUrl });
    }),
  );

  app.get(
    '/admin/webhooks',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const rows = await adminDb
        .select({ w: webhookDeliveries, partner: partners.name })
        .from(webhookDeliveries)
        .leftJoin(partners, eq(partners.id, webhookDeliveries.partnerId))
        .where(typeof req.query.status === 'string' ? eq(webhookDeliveries.status, req.query.status) : undefined)
        .orderBy(desc(webhookDeliveries.createdAt))
        .limit(300);
      res.json(rows.map((r) => ({ ...r.w, partner: r.partner })));
    }),
  );

  app.post(
    '/admin/webhooks/:id/retry',
    auth,
    requireRole('STATE'),
    ah(async (req, res) => {
      const [w] = await adminDb
        .update(webhookDeliveries)
        .set({ status: 'PENDING', nextAttemptAt: new Date(), createdAt: new Date() })
        .where(eq(webhookDeliveries.id, req.params.id!))
        .returning();
      if (!w) throw notFound('Delivery not found');
      res.json(w);
    }),
  );

  app.get(
    '/admin/projection',
    auth,
    requireRole('STATE'),
    ah(async (_req, res) => {
      const r = await adminDb.execute(sql`select status, count(*)::int as n from certificate_view group by status`);
      res.json({ counts: r.rows, streamLastSeq: await d.bus()?.lastSequence().catch(() => null) ?? null });
    }),
  );

  /**
   * Rebuild the read model from the event stream, without taking verification offline:
   * replay into a shadow table, swap it in atomically, then replay whatever arrived meanwhile.
   */
  let rebuilding = false;
  async function rebuild() {
    if (rebuilding) throw conflict('A rebuild is already running');
    const bus = busOrFail();
    rebuilding = true;
    const started = Date.now();
    try {
      await adminDb.execute(sql`truncate certificate_view_rebuild`);
      let events = 0;
      const lastSeq = await bus.replay(CERT_SUBJECTS, async (e) => {
        events++;
        await applySnapshot(adminDb, 'certificate_view_rebuild', (e.data as { certificate: CertificateSnapshot }).certificate);
      });
      await adminDb.transaction(async (tx) => {
        await tx.execute(sql`lock table certificate_view in exclusive mode`);
        // Never let an incomplete rebuild destroy good data: the rebuilt table must cover what we have.
        const [{ live, rebuilt }] = (await tx.execute(
          sql`select (select count(*)::int from certificate_view) as live, (select count(*)::int from certificate_view_rebuild) as rebuilt`,
        )).rows as [{ live: number; rebuilt: number }];
        if (rebuilt < live) throw new HttpError(409, 'REBUILD_INCOMPLETE', `Rebuild produced ${rebuilt} certificates but ${live} are live; nothing was changed`);
        await tx.execute(sql`delete from certificate_view`);
        await tx.execute(sql`insert into certificate_view select * from certificate_view_rebuild`);
      });
      let caughtUp = 0;
      await bus.replay(
        CERT_SUBJECTS,
        async (e) => {
          caughtUp++;
          await applySnapshot(adminDb, 'certificate_view', (e.data as { certificate: CertificateSnapshot }).certificate);
        },
        lastSeq + 1,
      );
      await cache.flushAll().catch(() => undefined);
      const [{ n }] = (await adminDb.execute(sql`select count(*)::int as n from certificate_view`)).rows as [{ n: number }];
      log.info({ events, caughtUp, certificates: n, ms: Date.now() - started }, 'projection rebuilt');
      return { eventsReplayed: events, caughtUp, certificates: n, lastSeq, ms: Date.now() - started };
    } finally {
      rebuilding = false;
    }
  }

  app.post(
    '/admin/projection/rebuild',
    auth,
    requireRole('STATE'),
    ah(async (_req, res) => {
      res.json(await rebuild());
    }),
  );

  // ------------------------------------------------------------------ internal (not routed by the gateway)
  app.post(
    '/internal/projection/wipe',
    ah(async (_req, res) => {
      if (!d.chaosEnabled) throw new HttpError(403, 'FORBIDDEN', 'Chaos endpoints are disabled');
      await adminDb.execute(sql`truncate certificate_view`);
      await cache.flushAll().catch(() => undefined);
      log.warn('CHAOS: verification read model wiped');
      res.json({ wiped: true });
    }),
  );
  app.post(
    '/internal/projection/rebuild',
    ah(async (_req, res) => {
      if (!d.chaosEnabled) throw new HttpError(403, 'FORBIDDEN', 'Chaos endpoints are disabled');
      res.json(await rebuild());
    }),
  );

  finalizeApp(app, log);
  return app;
}
