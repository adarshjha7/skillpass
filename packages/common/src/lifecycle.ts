import type { Server } from 'node:http';
import type { Logger } from './logger.js';

/** Repeats `fn` forever with a delay, never letting one failure stop the loop. */
export function startLoop(name: string, intervalMs: number, fn: () => Promise<number | void>, log: Logger) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const loop = async () => {
    if (stopped) return;
    let worked = 0;
    try {
      worked = (await fn()) ?? 0;
    } catch (err) {
      log.warn({ loop: name, err: (err as Error).message }, 'loop iteration failed');
    }
    if (!stopped) timer = setTimeout(loop, worked > 0 ? 10 : intervalMs);
  };
  timer = setTimeout(loop, 50);
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/** Graceful shutdown: stop taking work, finish in-flight work, close connections. */
export function onShutdown(log: Logger, server: Server | undefined, closers: Array<() => unknown>) {
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    server?.close();
    for (const c of closers) {
      try {
        await c();
      } catch {
        /* ignore */
      }
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => log.error({ err: (err as Error)?.message }, 'unhandled rejection'));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
