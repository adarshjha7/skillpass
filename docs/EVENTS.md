# Event catalogue

All events travel on the NATS JetStream stream **`SKILLPASS`**. The subject is `sp.<type>`, for example `sp.certificate.revoked`. The stream is stored on disk and is never truncated, so it is the replayable record of what happened. Each producer also keeps every event it ever emitted in its own `outbox` table.

## Envelope

Every event has the same envelope:

```json
{
  "id": "5d0c…",                         // unique event id: consumers de-duplicate on it (inbox table); broker Nats-Msg-Id
  "type": "certificate.revoked",
  "source": "certificate",               // producing service
  "occurredAt": "2026-11-28T10:15:02.113Z",
  "traceId": "8f3e…",                    // same id from the user's click through every downstream event
  "causationId": "a1b2…",                // id of the event that caused this one (absent for user actions)
  "aggregate": { "type": "certificate", "id": "<uuid>", "version": 2 },   // per-aggregate monotonic version
  "refs": { "batchId": "…", "certificateId": "…", "certificateNumber": "SP-2026-7K3M9Q2D" },
  "scope": { "centreId": "C-PUNE-001", "districtId": "D-PUNE" },          // who may see it in real time
  "actor": { "id": "…", "name": "Dr. Leela Iyer", "role": "STATE", "onBehalfOf": null, "delegationId": null },
  "data": { … }
}
```

## Delivery guarantees

| Concern | Guarantee | How |
|---|---|---|
| Publishing | At least once, never for a rolled-back change | Transactional outbox, relay, JetStream publish with `msgID = id` (the broker drops duplicates inside its de-duplication window) |
| Consuming | At least once, applied exactly once | Explicit ack; redelivery with backoff (0.5 s → 30 s); `processed_events(consumer, event_id)` written in the handler's transaction |
| Ordering | **Not** guaranteed across replicas | Consumers compare `aggregate.version` (or `caseVersion` / certificate `version`) and ignore anything older than what they hold |
| Poison messages | Sent to a dead-letter store after 25 deliveries | `dead_letters` table per service, alerted on |

## Events

| Type | Producer | Consumers | Aggregate | Key `data` fields |
|---|---|---|---|---|
| `identity.user.registered` | identity | workflow (reviewer roster) | user | `userId, username, name, role, districtId, centreId, active` |
| `course.rules.published` | batch | activity | course (`version` = rule version) | `courseCode, ruleVersionId, version, previousVersion, criteria[], note` |
| `batch.submitted` | batch | workflow | batch (`version` = revision) | `batchId, revision, title, centreId, centreName, districtId, course{code,name}, ruleVersion{id,version}, candidates[{candidateId, enrolmentNo, name, phone, attendancePct, theoryMarks, practicalMarks, qualified, reasons[]}], summary{total,qualified}, submittedBy` |
| `review.started` | workflow | batch | case | `batchId, caseId, caseVersion, revision, stage, assignees[{userId,name}], quorum, ruleVersion` |
| `review.vote.recorded` | workflow | activity | case | `… decision (APPROVE/REJECT/RETURN), reason, ruleVersion`; `actor.onBehalfOf` is set when the vote was cast through a hand-over |
| `review.stage.advanced` | workflow | batch | case | `… from, to` (DISTRICT→QUALITY→STATE) |
| `review.reassigned` | workflow | activity | case | `… from, to, reason (HANDOVER, HANDOVER_CONFLICT, HANDOVER_ENDED, SLA_BREACH), delegationId` |
| `review.escalated` | workflow | activity (state "stuck" list) | case | `… reason, deadline` |
| `review.override.recorded` | workflow | activity | case | `… candidateId, enrolmentNo, reason, failedReasons[], ruleVersion` |
| `batch.returned` | workflow | batch | case | `… reason, fromStage` |
| `batch.rejected` | workflow | batch | case | `… reason, fromStage` |
| `batch.approved` | workflow | certificate, batch | case | `batchId, caseId, caseVersion, revision, centre…, course, ruleVersion, approvedBy, candidates[CertifiableCandidate]`; each entry is a candidate decision plus an optional `override{reason, by, byName, at}` |
| `delegation.started` | workflow | activity | delegation | `delegationId, from, fromName, to, toName, endsAt, reason` |
| `delegation.ended` | workflow | activity | delegation | `delegationId, from, to, endedBy, returned` |
| `certificate.issued` | certificate | notification, verification, activity | certificate | `certificate{snapshot}, delivery{phone, candidateLink, pdfLink}, reason (BATCH_APPROVED/CORRECTION)` |
| `certificate.revoked` | certificate | verification, activity | certificate | `certificate{snapshot, status=REVOKED}, reason` |
| `certificate.replaced` | certificate | verification, activity | certificate | `certificate{snapshot of the OLD certificate, status=REPLACED, replacedByNumber}, reason` |
| `certificate.issuance.skipped` | certificate | activity | issuance-job | `batchId, candidateId, enrolmentNo, reason (ALREADY_CERTIFIED:<no>, NOT_QUALIFIED_WITHOUT_OVERRIDE)` |
| `batch.certified` | certificate | batch | issuance | `batchId, revision, issued, skipped, failed` |
| `correction.requested` | certificate | activity | correction | `correctionId, certificateId, number, currentName, requestedName, reason` |
| `correction.approved` | certificate | activity | correction | `correctionId, oldCertificateId, oldNumber, newCertificateId, newNumber, from, to` |
| `correction.rejected` | certificate | activity | correction | `correctionId, certificateId, note` |
| `notification.sent` | notification | activity | message | `messageId, certificateId, certificateNumber, channel, attemptNo, providerMessageId` |
| `notification.delivered` | notification | activity | message | `messageId, certificateId, certificateNumber, channel` |
| `notification.fallback` | notification | activity | message | `… from: WHATSAPP, to: SMS, reason` |
| `notification.failed` | notification | activity (stuck list) | message | `… reason, lastError` |
| `partner.webhook.delivered` | verification | activity | webhook | `deliveryId, partner, number, eventType, attempts` |
| `partner.webhook.dead` | verification | activity (stuck list) | webhook | `deliveryId, partner, number, attempts, lastError` |
| `verification.status.changed` | verification | activity (pushes to public/candidate pages watching that number) | certificate | `number, status, version` — emitted in the same transaction as the read-model change, so a page refetching on it always sees the new answer |

### Certificate snapshot (event-carried state)

```json
{
  "id": "uuid", "number": "SP-2026-7K3M9Q2D", "status": "VALID|REVOKED|REPLACED", "version": 1,
  "candidateId": "uuid", "enrolmentNo": "NSM-100001", "candidateName": "Ravi Kumar",
  "courseCode": "ELEC-ASST", "courseName": "Assistant Electrician",
  "centreId": "C-PUNE-001", "centreName": "Sunrise Skills Centre, Pune", "districtId": "D-PUNE",
  "batchId": "uuid", "ruleVersion": 3, "overrideReason": null,
  "issuedAt": "…", "revokedAt": null, "revokeReason": null,
  "replacedById": null, "replacedByNumber": null, "replacesId": null, "replacesNumber": null,
  "verificationCodeHash": "sha256 of the code printed in the QR"
}
```

## Privacy in the event log

The activity service stores every event in an immutable audit log after **redacting** `phone`, `candidateLink`, `pdfLink`, `webhookSecret` and `apiKey`. Real-time pushes to browsers carry only `{type, refs, occurredAt}`. Each page then refetches through the authorised API.

## Replay and rebuild

The verification read model is a pure function of the `sp.certificate.{issued,revoked,replaced}` events. It can be rebuilt with `POST /api/verification/admin/projection/rebuild`, which works in four steps:

1. Replay the stream into a shadow table.
2. Swap the shadow table in atomically.
3. Catch up on events that arrived during the replay.
4. Flush the cache.

Because the upserts are version-guarded, the result is identical however many times and in whatever order events are applied.
