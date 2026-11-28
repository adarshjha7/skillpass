import { bigserial, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Immutable, cross-service audit log: every event on the bus, with personal data redacted.
 * Answers "what happened to batch X / certificate Y / message Z, who did it, when, under which rule".
 */
export const events = pgTable(
  'events',
  {
    eventId: uuid('event_id').primaryKey(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    type: text('type').notNull(),
    source: text('source').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    traceId: text('trace_id').notNull(),
    causationId: uuid('causation_id'),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: text('aggregate_id').notNull(),
    aggregateVersion: text('aggregate_version').notNull(),
    batchId: uuid('batch_id'),
    caseId: uuid('case_id'),
    certificateId: uuid('certificate_id'),
    certificateNumber: text('certificate_number'),
    messageId: uuid('message_id'),
    correctionId: uuid('correction_id'),
    centreId: text('centre_id'),
    districtId: text('district_id'),
    actorId: text('actor_id'),
    actorName: text('actor_name'),
    actorRole: text('actor_role'),
    onBehalfOf: text('on_behalf_of'),
    payload: jsonb('payload').notNull(),
  },
  (t) => [
    index('events_batch').on(t.batchId),
    index('events_certificate').on(t.certificateId),
    index('events_number').on(t.certificateNumber),
    index('events_trace').on(t.traceId),
    index('events_message').on(t.messageId),
    index('events_seq').on(t.seq),
  ],
);
