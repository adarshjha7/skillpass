import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ah, createApp, createLogger, env, envInt, finalizeApp, HttpError, parse, signPayload, verifySignature } from '@skillpass/common';

/**
 * Stand-ins for WhatsApp, SMS and partner job portals. They behave like the real thing, badly:
 * they fail, time out (after having actually sent!), report delivery late or as failed, and go offline.
 * Every knob is adjustable at runtime through /control so tests and demos can break things on purpose.
 */
const log = createLogger('mock-providers');
const SECRET = env('PROVIDER_WEBHOOK_SECRET', 'dev-provider-secret');

type Channel = 'whatsapp' | 'sms';
interface ChannelConfig {
  down: boolean;
  failRate: number;
  timeoutRate: number;
  rejectRate: number;
  receiptFailRate: number;
  receiptDelayMs: [number, number];
  hangMs: number;
}
const defaults = (): Record<Channel, ChannelConfig> => ({
  whatsapp: { down: false, failRate: 0.15, timeoutRate: 0.05, rejectRate: 0, receiptFailRate: 0.15, receiptDelayMs: [300, 3000], hangMs: 8000 },
  sms: { down: false, failRate: 0.1, timeoutRate: 0.05, rejectRate: 0, receiptFailRate: 0.05, receiptDelayMs: [200, 2000], hangMs: 8000 },
});
let config = defaults();

interface ProviderMessage {
  id: string;
  key: string;
  channel: Channel;
  to: string;
  text: string;
  status: 'queued' | 'delivered' | 'failed';
  callbackUrl?: string;
  createdAt: string;
}
const byKey = new Map<string, ProviderMessage>();
const byId = new Map<string, ProviderMessage>();
interface InboxItem {
  channel: Channel;
  messageId: string;
  certificateNumber: string | null;
  text: string;
  at: string;
}
const inbox = new Map<string, InboxItem[]>();

interface PartnerPortal {
  secret?: string;
  down: boolean;
  received: Array<{ deliveryId: string; event: string; validSignature: boolean; body: unknown; at: string }>;
}
const portals = new Map<string, PartnerPortal>();
const portal = (name: string) => {
  if (!portals.has(name)) portals.set(name, { down: false, received: [] });
  return portals.get(name)!;
};

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sendReceipt(m: ProviderMessage) {
  if (!m.callbackUrl) return;
  const body = JSON.stringify({ id: m.id, idempotencyKey: m.key, status: m.status });
  // real providers retry callbacks for a while if the receiver is down
  for (let i = 0; i < 20; i++) {
    try {
      const res = await fetch(m.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signPayload(SECRET, body) }, body, signal: AbortSignal.timeout(3000) });
      if (res.ok) return;
    } catch {
      /* receiver down */
    }
    await sleep(5000);
  }
  log.warn({ id: m.id }, 'gave up delivering receipt');
}

function scheduleDelivery(m: ProviderMessage) {
  const cfg = config[m.channel];
  setTimeout(() => {
    m.status = Math.random() < cfg.receiptFailRate ? 'failed' : 'delivered';
    if (m.status === 'delivered') {
      const list = inbox.get(m.to) ?? [];
      list.push({ channel: m.channel, messageId: m.id, certificateNumber: m.text.match(/SP-\d{4}-[0-9A-Z]{8}/)?.[0] ?? null, text: m.text, at: new Date().toISOString() });
      inbox.set(m.to, list);
    }
    void sendReceipt(m);
  }, rand(cfg.receiptDelayMs[0], cfg.receiptDelayMs[1]));
}

const app = createApp({ service: 'mock-providers', log });

app.post(
  '/:channel(whatsapp|sms)/messages',
  ah(async (req, res) => {
    const channel = req.params.channel as Channel;
    const cfg = config[channel];
    if (!verifySignature(SECRET, req.rawBody ?? '', req.header('x-signature'))) throw new HttpError(401, 'BAD_SIGNATURE', 'unsigned request');
    if (cfg.down) throw new HttpError(503, 'UNAVAILABLE', `${channel} is down`);
    const key = req.header('idempotency-key');
    if (!key) throw new HttpError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
    const body = parse(z.object({ to: z.string(), text: z.string(), callbackUrl: z.string().url().optional() }), req.body);

    const existing = byKey.get(key);
    if (existing) return void res.status(202).json({ id: existing.id, status: existing.status, duplicate: true });

    const roll = Math.random();
    if (roll < cfg.failRate) throw new HttpError(500, 'PROVIDER_ERROR', 'internal provider error');
    if (roll < cfg.failRate + cfg.rejectRate) throw new HttpError(400, 'NOT_REACHABLE', `${body.to} is not reachable on ${channel}`);

    const m: ProviderMessage = { id: `${channel.slice(0, 2)}_${randomUUID()}`, key, channel, to: body.to, text: body.text, status: 'queued', callbackUrl: body.callbackUrl, createdAt: new Date().toISOString() };
    byKey.set(key, m);
    byId.set(m.id, m);
    scheduleDelivery(m);
    // The nasty case: the message IS sent, but the response never arrives in time.
    if (roll < cfg.failRate + cfg.rejectRate + cfg.timeoutRate) await sleep(cfg.hangMs);
    res.status(202).json({ id: m.id, status: m.status });
  }),
);

app.get('/:channel(whatsapp|sms)/messages/:id', (req, res) => {
  const m = byId.get(String(req.params.id));
  if (!m) return void res.status(404).json({ error: 'not found' });
  res.json({ id: m.id, status: m.status });
});

app.get('/phones', (_req, res) => {
  res.json(Object.fromEntries([...inbox.entries()].map(([phone, items]) => [phone, items.map((i) => ({ channel: i.channel, certificateNumber: i.certificateNumber, at: i.at }))])));
});
app.get('/phones/:phone/inbox', (req, res) => {
  res.json(inbox.get(String(req.params.phone)) ?? []);
});

// --- partner job portal stand-in ---
app.post('/partners/:name/config', (req, res) => {
  const p = portal(String(req.params.name));
  const body = parse(z.object({ secret: z.string().optional(), down: z.boolean().optional() }), req.body);
  if (body.secret !== undefined) p.secret = body.secret;
  if (body.down !== undefined) p.down = body.down;
  res.json({ name: req.params.name, down: p.down, hasSecret: !!p.secret });
});
app.post('/partners/:name/webhook', (req, res) => {
  const p = portal(String(req.params.name));
  if (p.down) return void res.status(503).json({ error: 'portal offline' });
  const validSignature = !!p.secret && verifySignature(p.secret, req.rawBody ?? '', req.header('x-skillpass-signature'));
  p.received.push({ deliveryId: String(req.header('x-skillpass-delivery-id')), event: String(req.header('x-skillpass-event')), validSignature, body: req.body, at: new Date().toISOString() });
  // A real partner rejects what it cannot verify.
  res.status(validSignature ? 200 : 401).json({ ok: validSignature });
});
app.get('/partners/:name/received', (req, res) => {
  res.json(portal(String(req.params.name)).received);
});

// --- chaos controls ---
app.get('/control', (_req, res) => {
  res.json({ channels: config, partners: Object.fromEntries([...portals.entries()].map(([k, v]) => [k, { down: v.down, received: v.received.length }])) });
});
app.post('/control/:channel(whatsapp|sms)', (req, res) => {
  const channel = req.params.channel as Channel;
  const body = parse(
    z.object({
      down: z.boolean().optional(),
      failRate: z.number().min(0).max(1).optional(),
      timeoutRate: z.number().min(0).max(1).optional(),
      rejectRate: z.number().min(0).max(1).optional(),
      receiptFailRate: z.number().min(0).max(1).optional(),
      receiptDelayMs: z.tuple([z.number().min(0), z.number().min(0)]).optional(),
      hangMs: z.number().min(0).max(60000).optional(),
    }),
    req.body,
  );
  config[channel] = { ...config[channel], ...body };
  log.warn({ channel, config: config[channel] }, 'provider behaviour changed');
  res.json(config[channel]);
});
app.post('/control/reset', (req, res) => {
  config = defaults();
  if (req.query.clear === 'true') {
    byKey.clear();
    byId.clear();
    inbox.clear();
    portals.clear();
  }
  res.json(config);
});

finalizeApp(app, log);
const port = envInt('PORT', 4010);
app.listen(port, () => log.info({ port }, 'mock providers listening'));
