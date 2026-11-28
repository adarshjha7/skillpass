import { sql } from 'drizzle-orm';
import { customType, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid, boolean } from 'drizzle-orm/pg-core';
import type { CertifiableCandidate } from '@skillpass/common';
export { outbox, processedEvents, deadLetters } from '@skillpass/common';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

export const certificates = pgTable(
  'certificates',
  {
    id: uuid('id').primaryKey(),
    /** public certificate number, e.g. SP-2026-7K3M9Q2D (random, not guessable from neighbours) */
    number: text('number').notNull().unique(),
    candidateId: uuid('candidate_id').notNull(),
    enrolmentNo: text('enrolment_no').notNull(),
    candidateName: text('candidate_name').notNull(),
    phone: text('phone').notNull(),
    courseCode: text('course_code').notNull(),
    courseName: text('course_name').notNull(),
    centreId: text('centre_id').notNull(),
    centreName: text('centre_name').notNull(),
    districtId: text('district_id').notNull(),
    batchId: uuid('batch_id').notNull(),
    batchRevision: integer('batch_revision').notNull(),
    ruleVersionId: uuid('rule_version_id').notNull(),
    ruleVersion: integer('rule_version').notNull(),
    qualified: boolean('qualified').notNull(),
    overrideReason: text('override_reason'),
    overrideBy: text('override_by'),
    /** VALID | REVOKED | REPLACED */
    status: text('status').notNull(),
    verificationCodeHash: text('verification_code_hash').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: text('revoked_by'),
    revokeReason: text('revoke_reason'),
    replacedById: uuid('replaced_by_id'),
    replacesId: uuid('replaces_id'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    // Never two valid certificates for the same person and course.
    uniqueIndex('certificates_one_valid_per_course').on(t.enrolmentNo, t.courseCode).where(sql`status = 'VALID'`),
    // A batch candidate gets at most one original certificate, however often issuance is retried.
    uniqueIndex('certificates_one_per_batch_candidate').on(t.batchId, t.candidateId).where(sql`replaces_id is null`),
    index('certificates_batch').on(t.batchId),
  ],
);

/** PDFs. Stored in Postgres locally so every replica sees them; object storage in production (DEPLOYMENT.md). */
export const certificateFiles = pgTable('certificate_files', {
  certificateId: uuid('certificate_id').primaryKey(),
  pdf: bytea('pdf').notNull(),
  sha256: text('sha256').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const issuanceBatches = pgTable('issuance_batches', {
  batchId: uuid('batch_id').primaryKey(),
  revision: integer('revision').notNull(),
  total: integer('total').notNull(),
  /** IN_PROGRESS | COMPLETED */
  status: text('status').notNull().default('IN_PROGRESS'),
  approvedEventId: uuid('approved_event_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

/**
 * One durable job per certificate to generate. Workers lease jobs with SKIP LOCKED; a crashed worker's
 * lease simply expires and another worker (or the same one after restart) picks the job up again.
 */
export const issuanceJobs = pgTable(
  'issuance_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    payload: jsonb('payload').$type<IssuancePayload>().notNull(),
    /** PENDING | DONE | SKIPPED | FAILED */
    status: text('status').notNull().default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    leasedUntil: timestamp('leased_until', { withTimezone: true }),
    leasedBy: text('leased_by'),
    lastError: text('last_error'),
    skipReason: text('skip_reason'),
    certificateId: uuid('certificate_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('issuance_jobs_batch_candidate').on(t.batchId, t.candidateId), index('issuance_jobs_status').on(t.status, t.leasedUntil)],
);

export interface IssuancePayload {
  candidate: CertifiableCandidate;
  batchId: string;
  revision: number;
  centreId: string;
  centreName: string;
  districtId: string;
  course: { code: string; name: string };
  ruleVersion: { id: string; version: number };
}

export const corrections = pgTable(
  'corrections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    certificateId: uuid('certificate_id').notNull(),
    currentName: text('current_name').notNull(),
    requestedName: text('requested_name').notNull(),
    reason: text('reason').notNull(),
    /** PENDING | APPROVED | REJECTED */
    status: text('status').notNull().default('PENDING'),
    decidedBy: text('decided_by'),
    decidedByName: text('decided_by_name'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decisionNote: text('decision_note'),
    newCertificateId: uuid('new_certificate_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('corrections_one_pending').on(t.certificateId).where(sql`status = 'PENDING'`)],
);
