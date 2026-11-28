import { randomUUID } from 'node:crypto';
import { currentTrace, newTraceId } from './trace.js';

/**
 * Every message on the bus uses this envelope. Consumers rely on:
 *  - `id`        to drop duplicates (inbox table),
 *  - `aggregate` (type/id/version) to ignore stale or out-of-order events,
 *  - `traceId` / `causationId` to stitch a timeline together across services,
 *  - `scope`     to decide who may see the event in real time (centre / district).
 */
export interface EventEnvelope<T = Record<string, unknown>> {
  id: string;
  type: EventType;
  source: string;
  occurredAt: string;
  traceId: string;
  causationId?: string;
  aggregate: { type: string; id: string; version: number };
  /** ids of the business objects this event is about, for tracing/timelines */
  refs: EventRefs;
  /** who is allowed to observe this event in real time */
  scope: { centreId?: string; districtId?: string };
  actor?: Actor;
  data: T;
}

export interface EventRefs {
  batchId?: string;
  caseId?: string;
  certificateId?: string;
  certificateNumber?: string;
  messageId?: string;
  correctionId?: string;
  deliveryId?: string;
  partnerId?: string;
  userId?: string;
  courseCode?: string;
}

export interface Actor {
  id: string;
  name: string;
  role: string;
  /** set when the actor is acting through a hand-over (delegation) */
  onBehalfOf?: string;
  delegationId?: string;
}

/** The full event catalogue. See docs/EVENTS.md for payloads. */
export const EventTypes = {
  UserRegistered: 'identity.user.registered',
  CourseRulesPublished: 'course.rules.published',
  BatchSubmitted: 'batch.submitted',
  ReviewStarted: 'review.started',
  ReviewVoteRecorded: 'review.vote.recorded',
  ReviewStageAdvanced: 'review.stage.advanced',
  ReviewReassigned: 'review.reassigned',
  ReviewEscalated: 'review.escalated',
  ReviewOverrideRecorded: 'review.override.recorded',
  BatchReturned: 'batch.returned',
  BatchRejected: 'batch.rejected',
  BatchApproved: 'batch.approved',
  DelegationStarted: 'delegation.started',
  DelegationEnded: 'delegation.ended',
  CertificateIssued: 'certificate.issued',
  CertificateRevoked: 'certificate.revoked',
  CertificateReplaced: 'certificate.replaced',
  CertificateIssuanceSkipped: 'certificate.issuance.skipped',
  BatchCertified: 'batch.certified',
  CorrectionRequested: 'correction.requested',
  CorrectionApproved: 'correction.approved',
  CorrectionRejected: 'correction.rejected',
  NotificationSent: 'notification.sent',
  NotificationDelivered: 'notification.delivered',
  NotificationFallback: 'notification.fallback',
  NotificationFailed: 'notification.failed',
  WebhookDelivered: 'partner.webhook.delivered',
  WebhookDead: 'partner.webhook.dead',
  /** emitted by verification AFTER its read model changed: safe trigger for 'refresh this certificate' */
  VerificationStatusChanged: 'verification.status.changed',
} as const;

export type EventType = (typeof EventTypes)[keyof typeof EventTypes];

/** NATS subject for an event type: `sp.<type>` (e.g. `sp.certificate.revoked`). */
export const subjectFor = (type: string) => `sp.${type}`;

export interface NewEvent<T> {
  type: EventType;
  aggregate: { type: string; id: string; version: number };
  refs?: EventRefs;
  scope?: { centreId?: string; districtId?: string };
  actor?: Actor;
  data: T;
}

export function buildEvent<T>(source: string, e: NewEvent<T>): EventEnvelope<T> {
  const trace = currentTrace();
  return {
    id: randomUUID(),
    type: e.type,
    source,
    occurredAt: new Date().toISOString(),
    traceId: trace?.traceId ?? newTraceId(),
    causationId: trace?.causationId,
    aggregate: e.aggregate,
    refs: e.refs ?? {},
    scope: e.scope ?? {},
    actor: e.actor,
    data: e.data,
  };
}

// ---- Shared payload shapes (the contract between services) ----

export interface CandidateDecision {
  candidateId: string;
  enrolmentNo: string;
  name: string;
  phone: string;
  attendancePct: number;
  theoryMarks: number | null;
  practicalMarks: number | null;
  qualified: boolean;
  reasons: string[];
}

export interface BatchSubmittedData {
  batchId: string;
  revision: number;
  title: string;
  centreId: string;
  centreName: string;
  districtId: string;
  course: { code: string; name: string };
  ruleVersion: { id: string; version: number };
  candidates: CandidateDecision[];
  summary: { total: number; qualified: number };
  submittedBy: string;
}

export interface CertifiableCandidate extends CandidateDecision {
  override?: { reason: string; by: string; byName: string; at: string };
}

export interface BatchApprovedData {
  batchId: string;
  caseId: string;
  caseVersion: number;
  revision: number;
  centreId: string;
  centreName: string;
  districtId: string;
  course: { code: string; name: string };
  ruleVersion: { id: string; version: number };
  approvedBy: string;
  candidates: CertifiableCandidate[];
}

export interface CaseEventData {
  batchId: string;
  caseId: string;
  caseVersion: number;
  revision: number;
  stage: string;
  [k: string]: unknown;
}

/** Event-carried state: certificate events contain the full current snapshot, so consumers never need to call back. */
export interface CertificateSnapshot {
  id: string;
  number: string;
  status: 'VALID' | 'REVOKED' | 'REPLACED';
  version: number;
  candidateId: string;
  enrolmentNo: string;
  candidateName: string;
  courseCode: string;
  courseName: string;
  centreId: string;
  centreName: string;
  districtId: string;
  batchId: string;
  ruleVersion: number;
  overrideReason: string | null;
  issuedAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
  replacedById: string | null;
  replacedByNumber: string | null;
  replacesId: string | null;
  replacesNumber: string | null;
  verificationCodeHash: string;
}

export interface CertificateIssuedData {
  certificate: CertificateSnapshot;
  /** private delivery details; only the notification service needs these (redacted in the activity log) */
  delivery: { phone: string; candidateLink: string; pdfLink: string };
  reason: 'BATCH_APPROVED' | 'CORRECTION';
}

export interface CertificateChangedData {
  certificate: CertificateSnapshot;
  reason: string;
}
