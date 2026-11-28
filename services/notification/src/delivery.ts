import { and, eq, ne, sql } from 'drizzle-orm';
import { appendEvent, EventTypes, signPayload, type Db, type Logger, type Tx } from '@skillpass/common';
import { attempts, messages } from './schema.js';
import { CircuitBreaker } from './breaker.js';

export const SERVICE = 'notification';
type Msg = typeof messages.$inferSelect;
export type Channel = 'WHATSAPP' | 'SMS';

export interface DeliverySettings {
  providers: Record<Channel, string>;
  callbackBase: string;
  providerSecret: string;
  maxAttempts: Record<Channel, number>;
  callTimeoutMs: number;
  receiptTimeoutMs: number;
  baseBackoffMs: number;
}

export const breakers: Record<Channel, CircuitBreaker> = {
  WHATSAPP: new CircuitBreaker('whatsapp', 5, 30_000),
  SMS: new CircuitBreaker('sms', 5, 15_000),
};

const backoff = (s: DeliverySettings, attempt: number) => {
  const base = Math.min(5 * 60_000, s.baseBackoffMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(base / 2 + Math.random() * (base / 2)); // jitter, so retries do not stampede a recovering provider
};
const later = (ms: number) => new Date(Date.now() + ms);

async function emit(tx: Tx | Db, m: Msg, type: (typeof EventTypes)[keyof typeof EventTypes], data: Record<string, unknown>) {
  await appendEvent(tx, SERVICE, {
    type,
    aggregate: { type: 'message', id: m.id, version: m.whatsappAttempts + m.smsAttempts + (type === EventTypes.NotificationDelivered ? 100 : 0) },
    refs: { messageId: m.id, certificateId: m.certificateId, certificateNumber: m.certificateNumber, batchId: m.batchId ?? undefined },
    scope: { centreId: m.centreId ?? undefined, districtId: m.districtId ?? undefined },
    data: { messageId: m.id, certificateId: m.certificateId, certificateNumber: m.certificateNumber, ...data },
  });
}

/** Lease the next message that is due for an attempt or whose receipt is overdue. */
export async function claimMessage(db: Db): Promise<Msg | undefined> {
  const res = await db.execute(sql`
    update messages set leased_until = now() + interval '30 seconds', updated_at = now()
    where id = (
      select id from messages
      where ((status = 'PENDING' and next_attempt_at <= now()) or (status = 'AWAITING_RECEIPT' and receipt_deadline < now()))
        and (leased_until is null or leased_until < now())
      order by next_attempt_at
      limit 1
      for update skip locked)
    returning id`);
  const id = (res.rows[0] as { id: string } | undefined)?.id;
  if (!id) return undefined;
  const [m] = await db.select().from(messages).where(eq(messages.id, id));
  return m;
}

class AlreadyDelivered extends Error {}

/** Every state change refuses to touch a message that is already DELIVERED (a receipt may land at any moment). */
async function update(db: Db | Tx, id: string, patch: Partial<typeof messages.$inferInsert>) {
  const [m] = await db
    .update(messages)
    .set({ ...patch, leasedUntil: patch.leasedUntil ?? null, updatedAt: new Date() })
    .where(and(eq(messages.id, id), ne(messages.status, 'DELIVERED')))
    .returning();
  if (!m) throw new AlreadyDelivered();
  return m;
}

export async function markDelivered(tx: Tx, m: Msg, channel: string) {
  if (m.status === 'DELIVERED') return;
  const done = await update(tx, m.id, { status: 'DELIVERED', deliveredVia: channel, deliveredAt: new Date(), lastError: null });
  await emit(tx, done, EventTypes.NotificationDelivered, { channel });
}

/** The current attempt definitely did not deliver: schedule the next try (same channel or fallback). */
async function attemptFailed(db: Db | Tx, m: Msg, s: DeliverySettings, error: string) {
  const n = m.channel === 'WHATSAPP' ? m.whatsappAttempts : m.smsAttempts;
  await update(db, m.id, { status: 'PENDING', currentKey: null, retrySameKey: 0, providerMessageId: null, receiptDeadline: null, receiptChecks: 0, nextAttemptAt: later(backoff(s, n)), lastError: error });
}

async function callProvider(s: DeliverySettings, channel: Channel, m: Msg, key: string) {
  const started = Date.now();
  const body = JSON.stringify({ to: m.phone, text: m.body, callbackUrl: `${s.callbackBase}/webhooks/receipts/${channel.toLowerCase()}` });
  try {
    const res = await fetch(`${s.providers[channel]}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key, 'x-signature': signPayload(s.providerSecret, body) },
      body,
      signal: AbortSignal.timeout(s.callTimeoutMs),
    });
    const json = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    return { kind: res.ok ? ('ACCEPTED' as const) : res.status >= 400 && res.status < 500 && res.status !== 429 ? ('REJECTED' as const) : ('ERROR' as const), status: res.status, providerId: json.id, error: json.error, ms: Date.now() - started };
  } catch (err) {
    const e = err as Error;
    const timeout = e.name === 'TimeoutError' || e.name === 'AbortError';
    // A timeout is ambiguous: the provider may have accepted the message. We retry with the SAME key.
    return { kind: timeout ? ('TIMEOUT' as const) : ('ERROR' as const), status: undefined, providerId: undefined, error: e.message, ms: Date.now() - started };
  }
}

/** One step of the delivery state machine for a leased message. */
export async function step(db: Db, s: DeliverySettings, m: Msg, log: Logger) {
  try {
    await stepInner(db, s, m, log);
  } catch (err) {
    if (err instanceof AlreadyDelivered) return; // a receipt won the race: nothing more to do
    throw err;
  }
}

async function stepInner(db: Db, s: DeliverySettings, m: Msg, log: Logger) {
  if (m.status === 'AWAITING_RECEIPT') return checkReceipt(db, s, m, log);
  let channel = m.channel as Channel;

  // A key whose calls keep timing out is given up after 3 tries, so one hung provider cannot stall a message forever.
  if (m.retrySameKey === 1 && m.currentKey) {
    const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(attempts).where(eq(attempts.idempotencyKey, m.currentKey))) as [{ n: number }];
    if (n >= 3) m = await update(db, m.id, { retrySameKey: 0, currentKey: null, lastError: 'provider kept timing out' });
  }

  if (channel === 'WHATSAPP' && m.retrySameKey === 0 && (m.whatsappAttempts >= s.maxAttempts.WHATSAPP || !breakers.WHATSAPP.canCall())) {
    const reason = m.whatsappAttempts >= s.maxAttempts.WHATSAPP ? 'WhatsApp attempts exhausted' : 'WhatsApp circuit open';
    m = await db.transaction(async (tx) => {
      const next = await update(tx, m.id, { channel: 'SMS', currentKey: null, retrySameKey: 0, nextAttemptAt: new Date() });
      await emit(tx, next, EventTypes.NotificationFallback, { from: 'WHATSAPP', to: 'SMS', reason });
      return next;
    });
    channel = 'SMS';
  }
  if (channel === 'SMS' && m.retrySameKey === 0 && m.smsAttempts >= s.maxAttempts.SMS) {
    await db.transaction(async (tx) => {
      const failed = await update(tx, m.id, { status: 'FAILED' });
      await emit(tx, failed, EventTypes.NotificationFailed, { reason: 'All WhatsApp and SMS attempts failed', lastError: m.lastError });
    });
    return;
  }
  if (channel === 'SMS' && !breakers.SMS.canCall()) {
    await update(db, m.id, { nextAttemptAt: later(5000), lastError: 'SMS circuit open' });
    return;
  }

  const reuse = m.retrySameKey === 1 && m.currentKey;
  const attemptNo = (channel === 'WHATSAPP' ? m.whatsappAttempts : m.smsAttempts) + (reuse ? 0 : 1);
  const key = reuse ? m.currentKey! : `${m.id}:${channel}:${attemptNo}`;
  const counts = channel === 'WHATSAPP' ? { whatsappAttempts: attemptNo } : { smsAttempts: attemptNo };
  // Persist the key BEFORE calling, so a crash mid-call leads to a retry with the same key (no double send).
  m = await update(db, m.id, { ...counts, currentKey: key, retrySameKey: 1, status: 'PENDING', nextAttemptAt: later(s.callTimeoutMs + 5000), leasedUntil: later(s.callTimeoutMs + 5000) });

  const r = await callProvider(s, channel, m, key);
  await db.insert(attempts).values({ messageId: m.id, channel, attemptNo, idempotencyKey: key, outcome: r.kind, httpStatus: r.status, providerMessageId: r.providerId, error: r.error, durationMs: r.ms });
  log.info({ messageId: m.id, channel, attemptNo, outcome: r.kind, status: r.status }, 'provider call');

  if (r.kind === 'ACCEPTED') {
    breakers[channel].success();
    await db.transaction(async (tx) => {
      const [cur] = await tx.select().from(messages).where(eq(messages.id, m.id)).for('update');
      if (!cur || cur.status === 'DELIVERED') return; // receipt beat us to it
      const next = await update(tx, m.id, { status: 'AWAITING_RECEIPT', providerMessageId: r.providerId, receiptDeadline: later(s.receiptTimeoutMs), receiptChecks: 0, retrySameKey: 0 });
      await emit(tx, next, EventTypes.NotificationSent, { channel, attemptNo, providerMessageId: r.providerId });
    });
    return;
  }
  breakers[channel].failure();
  if (r.kind === 'TIMEOUT') {
    await update(db, m.id, { status: 'PENDING', retrySameKey: 1, nextAttemptAt: later(backoff(s, attemptNo)), lastError: `timeout: ${r.error}` });
    return;
  }
  if (r.kind === 'REJECTED' && channel === 'WHATSAPP') {
    // e.g. number not on WhatsApp: retrying will not help, go straight to SMS
    await update(db, m.id, { whatsappAttempts: s.maxAttempts.WHATSAPP, status: 'PENDING', retrySameKey: 0, currentKey: null, nextAttemptAt: new Date(), lastError: `rejected ${r.status}: ${r.error}` });
    return;
  }
  await attemptFailed(db, { ...m, ...counts }, s, `${r.kind} ${r.status ?? ''}: ${r.error ?? ''}`);
}

/** No receipt in time: ask the provider. Only when it says failed (or stays silent too long) do we try again. */
async function checkReceipt(db: Db, s: DeliverySettings, m: Msg, log: Logger) {
  const channel = m.channel as Channel;
  let status: string | undefined;
  try {
    const res = await fetch(`${s.providers[channel]}/messages/${m.providerMessageId}`, { signal: AbortSignal.timeout(s.callTimeoutMs) });
    if (res.ok) status = ((await res.json()) as { status?: string }).status;
  } catch {
    status = undefined;
  }
  log.info({ messageId: m.id, channel, status }, 'receipt overdue, polled provider');
  await db.transaction(async (tx) => {
    const [cur] = await tx.select().from(messages).where(eq(messages.id, m.id)).for('update');
    if (!cur || cur.status !== 'AWAITING_RECEIPT' || cur.providerMessageId !== m.providerMessageId) return;
    if (status === 'delivered') return markDelivered(tx, cur, channel);
    if (status === 'failed' || cur.receiptChecks >= 3) return attemptFailed(tx, cur, s, status === 'failed' ? 'provider reported failure' : 'no delivery receipt');
    await update(tx, m.id, { receiptChecks: cur.receiptChecks + 1, receiptDeadline: later(s.receiptTimeoutMs) });
  });
}

/** Delivery receipt pushed by a provider (possibly late, duplicated or for an old attempt). */
export async function applyReceipt(db: Db, s: DeliverySettings, channel: Channel, key: string, status: 'delivered' | 'failed') {
  const messageId = key.split(':')[0]!;
  if (!/^[0-9a-f-]{36}$/.test(messageId)) return 'ignored';
  return db.transaction(async (tx) => {
    await tx.update(attempts).set({ receiptStatus: status, receiptAt: new Date() }).where(eq(attempts.idempotencyKey, key));
    const [m] = await tx.select().from(messages).where(eq(messages.id, messageId)).for('update');
    if (!m) return 'ignored';
    if (m.status === 'DELIVERED' || m.status === 'FAILED') return 'already-final';
    if (status === 'delivered') {
      await markDelivered(tx, m, channel);
      return 'delivered';
    }
    // a failure only matters if it is about the attempt we are currently waiting on
    if (m.currentKey === key && m.status === 'AWAITING_RECEIPT') {
      await attemptFailed(tx, m, s, `${channel} receipt: failed`);
      return 'retry-scheduled';
    }
    return 'stale';
  });
}
