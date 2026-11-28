import { boolean, integer, jsonb, pgTable, text, timestamp, unique, uuid, index } from 'drizzle-orm/pg-core';
import type { CandidateDecision } from '@skillpass/common';
export { outbox, processedEvents, deadLetters } from '@skillpass/common';

/** Roster of reviewers, projected from identity.user.registered events (no runtime call to identity). */
export const officers = pgTable('officers', {
  userId: uuid('user_id').primaryKey(),
  name: text('name').notNull(),
  role: text('role').notNull(),
  districtId: text('district_id'),
  active: boolean('active').notNull().default(true),
});

/** Review policy lives in data and is versioned, like course rules. */
export const policies = pgTable('policies', {
  version: integer('version').primaryKey(),
  districtQuorum: integer('district_quorum').notNull(),
  largeBatchThreshold: integer('large_batch_threshold').notNull(),
  slaSeconds: jsonb('sla_seconds').$type<Record<'DISTRICT' | 'QUALITY' | 'STATE', number>>().notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** One review case per batch; each resubmission starts a new revision of the same case. */
export const cases = pgTable(
  'cases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id').notNull().unique(),
    revision: integer('revision').notNull(),
    title: text('title').notNull(),
    centreId: text('centre_id').notNull(),
    centreName: text('centre_name').notNull(),
    districtId: text('district_id').notNull(),
    courseCode: text('course_code').notNull(),
    courseName: text('course_name').notNull(),
    ruleVersionId: uuid('rule_version_id').notNull(),
    ruleVersion: integer('rule_version').notNull(),
    candidateCount: integer('candidate_count').notNull(),
    qualifiedCount: integer('qualified_count').notNull(),
    candidates: jsonb('candidates').$type<CandidateDecision[]>().notNull(),
    /** DISTRICT | QUALITY | STATE | APPROVED | REJECTED | RETURNED */
    stage: text('stage').notNull(),
    quorum: integer('quorum').notNull(),
    largeBatchThreshold: integer('large_batch_threshold').notNull(),
    policyVersion: integer('policy_version').notNull(),
    stageEnteredAt: timestamp('stage_entered_at', { withTimezone: true }).notNull(),
    deadline: timestamp('deadline', { withTimezone: true }),
    escalationLevel: integer('escalation_level').notNull().default(0),
    escalated: boolean('escalated').notNull().default(false),
    escalationReason: text('escalation_reason'),
    /** incremented on every change and carried on every event, so consumers can ignore stale events */
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('cases_stage_deadline').on(t.stage, t.deadline)],
);

/** Who is expected to act on a case. Only the current holder of an ACTIVE assignment may vote at district stage. */
export const assignments = pgTable(
  'assignments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    caseId: uuid('case_id').notNull().references(() => cases.id),
    revision: integer('revision').notNull(),
    stage: text('stage').notNull(),
    officerId: uuid('officer_id').notNull(),
    originalOfficerId: uuid('original_officer_id').notNull(),
    /** set while held through a hand-over; authority ends when the delegation ends */
    delegationId: uuid('delegation_id'),
    /** ACTIVE | COMPLETED | RELEASED */
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('assignments_officer_status').on(t.officerId, t.status), index('assignments_case').on(t.caseId)],
);

export const votes = pgTable(
  'votes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    caseId: uuid('case_id').notNull().references(() => cases.id),
    revision: integer('revision').notNull(),
    stage: text('stage').notNull(),
    actorId: uuid('actor_id').notNull(),
    actorName: text('actor_name').notNull(),
    actorRole: text('actor_role').notNull(),
    onBehalfOf: uuid('on_behalf_of'),
    delegationId: uuid('delegation_id'),
    /** APPROVE | REJECT | RETURN */
    decision: text('decision').notNull(),
    reason: text('reason'),
    ruleVersion: integer('rule_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // one person, one vote per stage per revision — enforced by the database, not just the code
  (t) => [unique('votes_one_per_actor').on(t.caseId, t.revision, t.stage, t.actorId)],
);

export const overrides = pgTable(
  'overrides',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    caseId: uuid('case_id').notNull().references(() => cases.id),
    revision: integer('revision').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    reason: text('reason').notNull(),
    actorId: uuid('actor_id').notNull(),
    actorName: text('actor_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('overrides_one_per_candidate').on(t.caseId, t.revision, t.candidateId)],
);

export const delegations = pgTable('delegations', {
  id: uuid('id').primaryKey().defaultRandom(),
  fromOfficerId: uuid('from_officer_id').notNull(),
  toOfficerId: uuid('to_officer_id').notNull(),
  reason: text('reason'),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull().defaultNow(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  endedBy: text('ended_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
