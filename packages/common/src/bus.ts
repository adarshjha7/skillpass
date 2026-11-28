import {
  AckPolicy,
  DeliverPolicy,
  RetentionPolicy,
  StorageType,
  connect,
  headers,
  nanos,
  type JetStreamClient,
  type JetStreamManager,
  type JsMsg,
  type NatsConnection,
} from 'nats';
import { subjectFor, type EventEnvelope } from './events.js';
import type { Logger } from './logger.js';
import { runWithTrace } from './trace.js';
import { metrics } from './metrics.js';

export const STREAM = 'SKILLPASS';
const enc = new TextEncoder();
const dec = new TextDecoder();

export interface SubscribeOptions {
  /** durable consumer name; all replicas of a service share it, so each event goes to one replica */
  durable: string;
  subjects: string[];
  handler: (event: EventEnvelope, msg: JsMsg) => Promise<void>;
  maxDeliver?: number;
  ackWaitMs?: number;
  onDeadLetter?: (event: EventEnvelope, error: Error, deliveries: number) => Promise<void>;
}

/**
 * Thin wrapper over NATS JetStream.
 *  - one stream `SKILLPASS` holding every subject `sp.>` on disk (the replayable record of what happened)
 *  - publish de-duplicated by event id (`Nats-Msg-Id`) inside the stream's duplicate window
 *  - durable pull consumers with explicit ack: an event is redelivered until a handler acks it
 */
export class EventBus {
  private stopped = false;
  private constructor(
    readonly nc: NatsConnection,
    private readonly js: JetStreamClient,
    private readonly jsm: JetStreamManager,
    private readonly log: Logger,
  ) {}

  static async connect(url: string, service: string, log: Logger): Promise<EventBus> {
    for (let attempt = 1; ; attempt++) {
      try {
        const nc = await connect({
          servers: url.split(','),
          name: `${service}-${process.env.HOSTNAME ?? process.pid}`,
          maxReconnectAttempts: -1,
          reconnectTimeWait: 1000,
        });
        const jsm = await nc.jetstreamManager();
        const bus = new EventBus(nc, nc.jetstream(), jsm, log);
        await bus.ensureStream();
        log.info({ url }, 'connected to NATS JetStream');
        void (async () => {
          for await (const s of nc.status()) log.info({ type: s.type, data: String(s.data) }, 'nats status');
        })();
        return bus;
      } catch (err) {
        if (attempt >= 60) throw err;
        log.warn({ err: (err as Error).message, attempt }, 'broker not reachable yet, retrying');
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  get connected(): boolean {
    return !this.nc.isClosed() && this.nc.info !== undefined;
  }

  private async ensureStream() {
    try {
      await this.jsm.streams.info(STREAM);
    } catch {
      try {
        await this.jsm.streams.add({
          name: STREAM,
          subjects: ['sp.>'],
          storage: StorageType.File,
          retention: RetentionPolicy.Limits,
          max_age: 0,
          duplicate_window: nanos(5 * 60 * 1000),
        });
      } catch (err) {
        // another service created it concurrently
        if (!String((err as Error).message).includes('already in use')) await this.jsm.streams.info(STREAM);
      }
    }
  }

  async publish(event: EventEnvelope): Promise<void> {
    const h = headers();
    h.set('trace-id', event.traceId);
    h.set('event-type', event.type);
    await this.js.publish(subjectFor(event.type), enc.encode(JSON.stringify(event)), {
      msgID: event.id,
      headers: h,
      timeout: 5000,
    });
    metrics.eventsPublished.inc({ type: event.type });
  }

  async subscribe(opts: SubscribeOptions): Promise<void> {
    const maxDeliver = opts.maxDeliver ?? 25;
    const config = {
      durable_name: opts.durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subjects: opts.subjects,
      ack_wait: nanos(opts.ackWaitMs ?? 30_000),
      max_deliver: maxDeliver,
      max_ack_pending: 500,
    };
    try {
      await this.jsm.consumers.info(STREAM, opts.durable);
      await this.jsm.consumers.update(STREAM, opts.durable, {
        filter_subjects: config.filter_subjects,
        ack_wait: config.ack_wait,
        max_deliver: config.max_deliver,
        max_ack_pending: config.max_ack_pending,
      });
    } catch {
      await this.jsm.consumers.add(STREAM, config);
    }

    const run = async () => {
      while (!this.stopped) {
        try {
          const consumer = await this.js.consumers.get(STREAM, opts.durable);
          const messages = await consumer.consume({ max_messages: 50 });
          for await (const m of messages) {
            await this.dispatch(m, opts, maxDeliver);
            if (this.stopped) break;
          }
        } catch (err) {
          if (this.stopped) return;
          this.log.warn({ err: (err as Error).message, durable: opts.durable }, 'consumer loop error; restarting');
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    };
    void run();
  }

  private async dispatch(m: JsMsg, opts: SubscribeOptions, maxDeliver: number) {
    let event: EventEnvelope;
    try {
      event = JSON.parse(dec.decode(m.data)) as EventEnvelope;
    } catch {
      this.log.error({ subject: m.subject }, 'unparseable message; terminating it');
      m.term();
      return;
    }
    const deliveries = m.info.redeliveryCount;
    await runWithTrace({ traceId: event.traceId, causationId: event.id }, async () => {
      const started = Date.now();
      try {
        await opts.handler(event, m);
        m.ack();
        metrics.eventsConsumed.inc({ consumer: opts.durable, type: event.type, outcome: 'ok' });
        this.log.debug({ type: event.type, eventId: event.id, ms: Date.now() - started }, 'event handled');
      } catch (err) {
        const e = err as Error;
        metrics.eventsConsumed.inc({ consumer: opts.durable, type: event.type, outcome: 'error' });
        if (deliveries >= maxDeliver) {
          this.log.error({ err: e.message, type: event.type, eventId: event.id, deliveries }, 'event dead-lettered');
          try {
            await opts.onDeadLetter?.(event, e, deliveries);
          } finally {
            m.term();
          }
          return;
        }
        // exponential backoff: 0.5s, 1s, 2s ... capped at 30s
        const delay = Math.min(30_000, 500 * 2 ** Math.max(0, deliveries - 1));
        this.log.warn({ err: e.message, type: event.type, eventId: event.id, deliveries, retryInMs: delay }, 'event handler failed; will retry');
        m.nak(delay);
      }
    });
  }

  /** Live, best-effort fan-out (every replica gets every event). Used only for real-time UI hints. */
  subscribeLive(subject: string, handler: (event: EventEnvelope) => void) {
    const sub = this.nc.subscribe(subject);
    void (async () => {
      for await (const m of sub) {
        try {
          handler(JSON.parse(dec.decode(m.data)) as EventEnvelope);
        } catch (err) {
          this.log.warn({ err: (err as Error).message }, 'live handler failed');
        }
      }
    })();
    return sub;
  }

  /**
   * Replay every stored event matching `subjects` in stream order (optionally from a sequence).
   * Returns the last stream sequence seen. Used to rebuild read models from the record of what happened.
   */
  async replay(subjects: string[], handler: (event: EventEnvelope, seq: number) => Promise<void>, fromSeq?: number): Promise<number> {
    const consumer = await this.js.consumers.get(STREAM, {
      filterSubjects: subjects,
      ...(fromSeq ? { deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: fromSeq } : {}),
    });
    let lastSeq = fromSeq ? fromSeq - 1 : 0;
    // How many matching events the server holds right now: the replay must account for every one of them.
    const expected = (await consumer.info()).num_pending;
    let processed = 0;
    for (;;) {
      // Drain the fetched batch into memory first. Doing slow work while iterating lets the pull request
      // expire mid-batch, and the client then silently ends the batch early (found by the rebuild test).
      const batch = await consumer.fetch({ max_messages: 500, expires: 5000 });
      const msgs: Array<{ seq: number; data: Uint8Array; pending: number }> = [];
      for await (const m of batch) msgs.push({ seq: m.seq, data: m.data, pending: m.info.pending });
      for (const m of msgs) {
        lastSeq = m.seq;
        await handler(JSON.parse(dec.decode(m.data)) as EventEnvelope, m.seq);
      }
      processed += msgs.length;
      const last = msgs.at(-1);
      if (last && last.pending === 0) break;
      if (!last && (await consumer.info()).num_pending === 0) break;
    }
    if (processed < expected) {
      await consumer.delete().catch(() => undefined);
      throw new Error(`Replay incomplete: processed ${processed} of ${expected} events`);
    }
    await consumer.delete().catch(() => undefined);
    return lastSeq;
  }

  async lastSequence(): Promise<number> {
    const info = await this.jsm.streams.info(STREAM);
    return info.state.last_seq;
  }

  async close() {
    this.stopped = true;
    await this.nc.drain().catch(() => undefined);
  }
}
