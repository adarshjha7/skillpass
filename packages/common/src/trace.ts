import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Trace context travels with every HTTP request and every event so that one batch,
 * certificate or message can be followed across services (logs + activity timeline).
 */
export interface TraceContext {
  traceId: string;
  /** id of the event currently being handled, used as causationId for events it produces */
  causationId?: string;
}

export const traceStorage = new AsyncLocalStorage<TraceContext>();

export function currentTrace(): TraceContext | undefined {
  return traceStorage.getStore();
}

export function newTraceId(): string {
  return randomUUID().replace(/-/g, '');
}

export function runWithTrace<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}
