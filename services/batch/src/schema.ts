import { doublePrecision, integer, jsonb, pgTable, text, timestamp, unique, uuid, boolean } from 'drizzle-orm/pg-core';
import type { Criterion, CriterionResult } from './rules.js';
export { outbox, processedEvents, deadLetters } from '@skillpass/common';

export const courses = pgTable('courses', {
  code: text('code').primaryKey(),
  name: text('name').notNull(),
  maxTheory: integer('max_theory').notNull(),
  maxPractical: integer('max_practical').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Rule versions are immutable. Changing a course's rules = inserting version n+1. */
export const ruleVersions = pgTable(
  'rule_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    courseCode: text('course_code').notNull().references(() => courses.code),
    version: integer('version').notNull(),
    criteria: jsonb('criteria').$type<Criterion[]>().notNull(),
    note: text('note'),
    createdBy: text('created_by').notNull(),
    createdByName: text('created_by_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('rule_versions_course_version').on(t.courseCode, t.version)],
);

export const batches = pgTable('batches', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  centreId: text('centre_id').notNull(),
  centreName: text('centre_name').notNull(),
  districtId: text('district_id').notNull(),
  courseCode: text('course_code').notNull().references(() => courses.code),
  /** DRAFT -> SUBMITTED -> IN_REVIEW -> (RETURNED -> SUBMITTED ...) -> APPROVED -> CERTIFIED | REJECTED */
  status: text('status').notNull().default('DRAFT'),
  /** workflow stage as last reported by the workflow service (DISTRICT / QUALITY / STATE) */
  stage: text('stage'),
  /** increments on every submission; each submission is judged and recorded separately */
  revision: integer('revision').notNull().default(0),
  submittedRuleVersionId: uuid('submitted_rule_version_id'),
  submittedRuleVersion: integer('submitted_rule_version'),
  lastReason: text('last_reason'),
  /** highest workflow case version applied: makes status updates immune to duplicate / out-of-order events */
  workflowVersion: integer('workflow_version').notNull().default(0),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const candidates = pgTable(
  'candidates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id').notNull().references(() => batches.id),
    enrolmentNo: text('enrolment_no').notNull(),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    attendancePct: doublePrecision('attendance_pct').notNull(),
    theoryMarks: doublePrecision('theory_marks'),
    practicalMarks: doublePrecision('practical_marks'),
    sourceRow: integer('source_row'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('candidates_batch_enrolment').on(t.batchId, t.enrolmentNo)],
);

/** The recorded decision for each candidate in each submitted revision, with the exact rule version used. */
export const evaluations = pgTable(
  'evaluations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id').notNull().references(() => batches.id),
    revision: integer('revision').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    ruleVersionId: uuid('rule_version_id').notNull(),
    ruleVersion: integer('rule_version').notNull(),
    qualified: boolean('qualified').notNull(),
    results: jsonb('results').$type<CriterionResult[]>().notNull(),
    evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('evaluations_batch_rev_candidate').on(t.batchId, t.revision, t.candidateId)],
);
