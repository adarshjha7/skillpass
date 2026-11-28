import { pino } from 'pino';
import { currentTrace } from './trace.js';

export function createLogger(service: string) {
  return pino({
    level: process.env.LOG_LEVEL ?? 'info',
    base: { service, instance: process.env.HOSTNAME },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin() {
      const t = currentTrace();
      return t ? { traceId: t.traceId, causationId: t.causationId } : {};
    },
  });
}

export type Logger = ReturnType<typeof createLogger>;
