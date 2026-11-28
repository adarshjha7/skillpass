import { index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
export { outbox, processedEvents, deadLetters } from '@skillpass/common';

/** Exactly one message per certificate (certificate_id is unique). */
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    certificateId: uuid('certificate_id').notNull().unique(),
    certificateNumber: text('certificate_number').notNull(),
    batchId: uuid('batch_id'),
    centreId: text('centre_id'),
    districtId: text('district_id'),
    phone: text('phone').notNull(),
    body: text('body').notNull(),
    /** WHATSAPP first; SMS after WhatsApp is exhausted or unavailable */
    channel: text('channel').notNull().default('WHATSAPP'),
    /** PENDING | AWAITING_RECEIPT | DELIVERED | FAILED */
    status: text('status').notNull().default('PENDING'),
    whatsappAttempts: integer('whatsapp_attempts').notNull().default(0),
    smsAttempts: integer('sms_attempts').notNull().default(0),
    /** idempotency key of the attempt in flight; reused when a call timed out (outcome unknown) */
    currentKey: text('current_key'),
    retrySameKey: integer('retry_same_key').notNull().default(0),
    providerMessageId: text('provider_message_id'),
    receiptChecks: integer('receipt_checks').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    receiptDeadline: timestamp('receipt_deadline', { withTimezone: true }),
    leasedUntil: timestamp('leased_until', { withTimezone: true }),
    lastError: text('last_error'),
    deliveredVia: text('delivered_via'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('messages_due').on(t.status, t.nextAttemptAt), index('messages_batch').on(t.batchId)],
);

/** Every provider call, for tracing what happened to a message. */
export const attempts = pgTable(
  'attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    messageId: uuid('message_id').notNull(),
    channel: text('channel').notNull(),
    attemptNo: integer('attempt_no').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    /** ACCEPTED | ERROR | TIMEOUT | REJECTED */
    outcome: text('outcome').notNull(),
    httpStatus: integer('http_status'),
    providerMessageId: text('provider_message_id'),
    error: text('error'),
    receiptStatus: text('receipt_status'),
    receiptAt: timestamp('receipt_at', { withTimezone: true }),
    durationMs: integer('duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('attempts_message').on(t.messageId), index('attempts_key').on(t.idempotencyKey)],
);
