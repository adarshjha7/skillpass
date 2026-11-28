import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { createDb, createLogger, env, envBool, envInt, EventBus, loadPublicKey, onShutdown, OutboxRelay, runMigrations } from '@skillpass/common';
import { buildApi } from './api.js';
import { startWorker } from './worker.js';
import { CertCache } from './projection.js';

/**
 * One image, two roles. `api` answers verification requests and depends only on its own
 * Postgres + Redis. `worker` keeps the read model up to date and delivers partner webhooks.
 * Separating them means a slow projection or a flood of webhooks never slows verification down.
 */
const ROLE = (process.env.SERVICE_ROLE ?? 'all') as 'api' | 'worker' | 'all';
const log = createLogger(`verification-${ROLE}`);

async function main() {
  const url = env('DATABASE_URL');
  // Separate pools = bulkheads: partner bulk traffic cannot starve the public page or the worker.
  const admin = createDb(url, 4);
  const publicDb = createDb(url, envInt('PUBLIC_POOL_SIZE', 10));
  const partnerDb = createDb(url, envInt('PARTNER_POOL_SIZE', 6));
  const migrations = runMigrations(admin.pool, admin.db, fileURLToPath(new URL('../drizzle', import.meta.url)), log);
  // The worker needs the schema before consuming; the API must come up even if Postgres is down (it can answer from cache).
  if (ROLE !== 'api') await migrations;
  else migrations.catch((err) => log.error({ err: (err as Error).message }, 'migrations failed'));

  const redis = new Redis(env('REDIS_URL', 'redis://localhost:6379'), {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 2000,
    commandTimeout: 300,
    retryStrategy: (n) => Math.min(n * 200, 2000),
  });
  redis.on('error', (err) => log.debug({ err: err.message }, 'redis error'));
  const cache = new CertCache(redis, log);
  // Same idea for the broker: the API only needs it for admin rebuilds, so it never waits for it.
  const busRef: { bus: EventBus | null } = { bus: null };
  const connecting = EventBus.connect(env('NATS_URL', 'nats://localhost:4222'), 'verification', log).then((b) => (busRef.bus = b));
  if (ROLE !== 'api') await connecting;
  else connecting.catch((err) => log.error({ err: (err as Error).message }, 'broker connection failed'));
  const closers: Array<() => unknown> = [() => busRef.bus?.close()];

  if (ROLE === 'worker' || ROLE === 'all') {
    const bus = busRef.bus!;
    const relay = new OutboxRelay(admin.db, bus, log);
    relay.start();
    const stop = await startWorker(admin.db, redis, cache, bus, log, {
      baseBackoffMs: envInt('WEBHOOK_BASE_BACKOFF_MS', 5000),
      maxBackoffMs: envInt('WEBHOOK_MAX_BACKOFF_MS', 3600_000),
      maxAgeMs: envInt('WEBHOOK_MAX_AGE_MS', 72 * 3600_000),
      timeoutMs: envInt('WEBHOOK_TIMEOUT_MS', 5000),
    });
    closers.push(stop, () => relay.stop());
  }

  let server;
  if (ROLE === 'api' || ROLE === 'all') {
    const app = buildApi({
      log,
      publicDb: publicDb.db,
      partnerDb: partnerDb.db,
      adminDb: admin.db,
      redis,
      cache,
      bus: () => busRef.bus,
      publicKey: loadPublicKey(),
      chaosEnabled: envBool('CHAOS_ENABLED', false),
      ready: async () => ({
        db: await publicDb.pool.query('select 1').then(() => true, () => false),
        cache: redis.status === 'ready',
      }),
    });
    const port = envInt('PORT', 4006);
    server = app.listen(port, () => log.info({ port }, 'verification api listening'));
  }
  onShutdown(log, server, [...closers, () => redis.quit(), () => admin.pool.end(), () => publicDb.pool.end(), () => partnerDb.pool.end()]);
}

main().catch((err) => {
  log.fatal({ err: err.message, stack: err.stack }, 'failed to start');
  process.exit(1);
});
