import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { ZodError, type ZodType, type ZodTypeDef } from 'zod';
import type { Logger } from './logger.js';
import { currentTrace, newTraceId, runWithTrace } from './trace.js';
import { metrics, registry } from './metrics.js';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, 'BAD_REQUEST', msg, details);
export const notFound = (msg = 'Not found') => new HttpError(404, 'NOT_FOUND', msg);
export const forbidden = (msg = 'You are not allowed to do this') => new HttpError(403, 'FORBIDDEN', msg);
export const conflict = (msg: string, details?: unknown) => new HttpError(409, 'CONFLICT', msg, details);

/** Wrap async handlers so rejections reach the error middleware (Express 4). */
export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function parse<T>(schema: ZodType<T, ZodTypeDef, unknown>, data: unknown): T {
  return schema.parse(data);
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      rawBody?: string;
    }
  }
}

export interface AppOptions {
  service: string;
  log: Logger;
  /** dependency checks for /health/ready */
  ready?: () => Promise<Record<string, boolean>>;
  jsonLimit?: string;
}

export function createApp(opts: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  // Trace context: accept the caller's trace id (so a UI action can be followed) or start a new one.
  app.use((req, res, next) => {
    const incoming = req.header('x-trace-id');
    const traceId = incoming && /^[a-zA-Z0-9-]{8,64}$/.test(incoming) ? incoming : newTraceId();
    res.setHeader('x-trace-id', traceId);
    runWithTrace({ traceId }, () => next());
  });

  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      const route = (req.route?.path as string | undefined) ?? 'unmatched';
      metrics.httpRequests.observe({ method: req.method, route, status: String(res.statusCode) }, seconds);
      if (!req.path.startsWith('/health') && req.path !== '/metrics') {
        opts.log.info({ method: req.method, path: req.path, status: res.statusCode, ms: Math.round(seconds * 1000) }, 'http');
      }
    });
    next();
  });

  app.use(
    express.json({
      limit: opts.jsonLimit ?? '2mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf.toString('utf8');
      },
    }),
  );

  app.get('/health/live', (_req, res) => {
    res.json({ status: 'ok', service: opts.service });
  });
  app.get(
    '/health/ready',
    ah(async (_req, res) => {
      const checks = opts.ready ? await opts.ready().catch(() => ({ checks: false })) : {};
      const ok = Object.values(checks).every(Boolean);
      res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'degraded', service: opts.service, checks });
    }),
  );
  app.get(
    '/metrics',
    ah(async (_req, res) => {
      res.setHeader('content-type', registry.contentType);
      res.send(await registry.metrics());
    }),
  );
  return app;
}

/** 404 + error handler. Call after routes are registered. */
export function finalizeApp(app: express.Express, log: Logger) {
  app.use((_req, _res, next) => next(notFound('Route not found')));
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const traceId = currentTrace()?.traceId;
    if (err instanceof ZodError) {
      res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request is invalid',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          traceId,
        },
      });
      return;
    }
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details, traceId } });
      return;
    }
    const e = err as { type?: string; code?: string; message?: string; status?: number };
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'BAD_JSON', message: 'Body is not valid JSON', traceId } });
      return;
    }
    if (e?.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'TOO_LARGE', message: 'Request body too large', traceId } });
      return;
    }
    if (e?.code === '23505') {
      res.status(409).json({ error: { code: 'CONFLICT', message: 'Conflicting write (duplicate)', traceId } });
      return;
    }
    log.error({ err: e?.message, stack: (err as Error)?.stack }, 'unhandled error');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong', traceId } });
  });
}

export async function fetchJson(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const trace = currentTrace();
  const res = await fetch(url, {
    ...init,
    headers: { 'content-type': 'application/json', ...(trace ? { 'x-trace-id': trace.traceId } : {}), ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(init.timeoutMs ?? 5000),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    /* keep text */
  }
  return { status: res.status, body, headers: res.headers };
}
