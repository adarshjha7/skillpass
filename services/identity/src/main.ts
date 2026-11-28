import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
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
  finalizeApp,
  HttpError,
  loadPublicKey,
  onShutdown,
  OutboxRelay,
  parse,
  requireRole,
  runMigrations,
  signToken,
  user,
  type AuthUser,
} from '@skillpass/common';
import { users } from './schema.js';
import { DISTRICTS, seedUsers } from './seed.js';

const SERVICE = 'identity';
const log = createLogger(SERVICE);

async function main() {
  const { pool, db } = createDb(env('DATABASE_URL'));
  await runMigrations(pool, db, fileURLToPath(new URL('../drizzle', import.meta.url)), log);
  const bus = await EventBus.connect(env('NATS_URL', 'nats://localhost:4222'), SERVICE, log);
  const relay = new OutboxRelay(db, bus, log);
  relay.start();

  const created = await seedUsers(db);
  if (created) log.info({ created }, 'seeded demo users');

  const privateKey = fs.readFileSync(env('JWT_PRIVATE_KEY_PATH', '/keys/jwt-dev-private.pem'), 'utf8');
  const publicKey = loadPublicKey();
  const ttl = envInt('TOKEN_TTL_SECONDS', 8 * 3600);

  const app = createApp({
    service: SERVICE,
    log,
    ready: async () => ({ db: await pool.query('select 1').then(() => true, () => false), broker: bus.connected }),
  });

  // Very small brute-force guard per username (in-memory, per instance). See DEPLOYMENT.md for the production version.
  const failures = new Map<string, { n: number; until: number }>();

  app.post(
    '/auth/login',
    ah(async (req, res) => {
      const body = parse(z.object({ username: z.string().min(1).max(100), password: z.string().min(1).max(200) }), req.body);
      const f = failures.get(body.username);
      if (f && f.until > Date.now()) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many failed attempts; try again shortly');
      const [u] = await db.select().from(users).where(eq(users.username, body.username));
      const ok = u && u.active && (await bcrypt.compare(body.password, u.passwordHash));
      if (!ok || !u) {
        const n = (f?.n ?? 0) + 1;
        failures.set(body.username, { n, until: n >= 5 ? Date.now() + 60_000 : 0 });
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Wrong username or password');
      }
      failures.delete(body.username);
      const authUser: AuthUser = {
        id: u.id,
        username: u.username,
        name: u.name,
        role: u.role as AuthUser['role'],
        centreId: u.centreId ?? undefined,
        centreName: u.centreName ?? undefined,
        districtId: u.districtId ?? undefined,
      };
      res.json({ token: signToken(authUser, privateKey, ttl), user: authUser, expiresIn: ttl });
    }),
  );

  app.get('/auth/me', authenticate(publicKey), (req, res) => {
    res.json(user(req));
  });

  app.get('/districts', (_req, res) => {
    res.json(DISTRICTS);
  });

  /** Demo login screen lists accounts (no passwords) — local demo convenience only. */
  app.get(
    '/demo/accounts',
    ah(async (_req, res) => {
      const rows = await db.select({ username: users.username, name: users.name, role: users.role, districtId: users.districtId, centreId: users.centreId }).from(users);
      res.json(rows);
    }),
  );

  app.get(
    '/users',
    authenticate(publicKey),
    requireRole('STATE'),
    ah(async (_req, res) => {
      const rows = await db
        .select({ id: users.id, username: users.username, name: users.name, role: users.role, districtId: users.districtId, centreId: users.centreId, active: users.active })
        .from(users);
      res.json(rows);
    }),
  );

  finalizeApp(app, log);
  const server = app.listen(envInt('PORT', 4001), () => log.info({ port: envInt('PORT', 4001) }, 'identity listening'));
  onShutdown(log, server, [() => relay.stop(), () => bus.close(), () => pool.end()]);
}

main().catch((err) => {
  log.fatal({ err: err.message, stack: err.stack }, 'failed to start');
  process.exit(1);
});
