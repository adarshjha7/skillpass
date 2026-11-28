import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
export { outbox, processedEvents, deadLetters } from '@skillpass/common';

const viewColumns = () => ({
  number: text('number').primaryKey(),
  certificateId: uuid('certificate_id').notNull(),
  status: text('status').notNull(),
  candidateName: text('candidate_name').notNull(),
  courseCode: text('course_code').notNull(),
  courseName: text('course_name').notNull(),
  centreName: text('centre_name').notNull(),
  districtId: text('district_id').notNull(),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  replacedByNumber: text('replaced_by_number'),
  replacesNumber: text('replaces_number'),
  codeHash: text('code_hash').notNull(),
  version: integer('version').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Read model answering "is this certificate genuine?". It is derived ONLY from certificate events,
 * so it can be thrown away and rebuilt from the event stream at any time.
 */
export const certificateView = pgTable('certificate_view', viewColumns());
/** Shadow table used while rebuilding, swapped in when complete (verification keeps answering meanwhile). */
export const certificateViewRebuild = pgTable('certificate_view_rebuild', viewColumns());

export const partners = pgTable('partners', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  apiKeyHash: text('api_key_hash').notNull().unique(),
  apiKeyPrefix: text('api_key_prefix').notNull(),
  webhookUrl: text('webhook_url'),
  /** needed in clear to sign webhooks; encrypted with a KMS key in production (DEPLOYMENT.md) */
  webhookSecret: text('webhook_secret').notNull(),
  ratePerMinute: integer('rate_per_minute').notNull(),
  burst: integer('burst').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Which partner has checked which certificate: they are told if it later changes. */
export const partnerChecks = pgTable(
  'partner_checks',
  {
    partnerId: uuid('partner_id').notNull(),
    number: text('number').notNull(),
    firstCheckedAt: timestamp('first_checked_at', { withTimezone: true }).notNull().defaultNow(),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.partnerId, t.number] }), index('partner_checks_number').on(t.number)],
);

/** Written in the same transaction as the view change; turned into deliveries after commit. */
export const fanoutTasks = pgTable('fanout_tasks', {
  eventId: uuid('event_id').primaryKey(),
  number: text('number').notNull(),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').notNull(),
  status: text('status').notNull().default('PENDING'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    partnerId: uuid('partner_id').notNull(),
    eventId: uuid('event_id').notNull(),
    number: text('number').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').notNull(),
    /** PENDING | DELIVERED | DEAD */
    status: text('status').notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leasedUntil: timestamp('leased_until', { withTimezone: true }),
    lastError: text('last_error'),
    lastStatus: integer('last_status'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => [unique('webhook_one_per_partner_event').on(t.partnerId, t.eventId), index('webhook_due').on(t.status, t.nextAttemptAt)],
);

/** Cache keys whose invalidation failed (Redis unreachable) and must be retried. */
export const cacheInvalidations = pgTable('cache_invalidations', {
  number: text('number').primaryKey(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
