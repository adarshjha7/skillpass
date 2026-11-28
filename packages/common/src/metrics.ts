import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const metrics = {
  httpRequests: new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  }),
  eventsPublished: new client.Counter({
    name: 'events_published_total',
    help: 'Events published to the broker',
    labelNames: ['type'],
    registers: [registry],
  }),
  eventsConsumed: new client.Counter({
    name: 'events_consumed_total',
    help: 'Events handled by consumers',
    labelNames: ['consumer', 'type', 'outcome'],
    registers: [registry],
  }),
  gauge(name: string, help: string, collect: () => Promise<number>) {
    return new client.Gauge({
      name,
      help,
      registers: [registry],
      async collect() {
        try {
          this.set(await collect());
        } catch {
          /* ignore */
        }
      },
    });
  },
  counter(name: string, help: string, labelNames: string[] = []) {
    return new client.Counter({ name, help, labelNames, registers: [registry] });
  },
};
