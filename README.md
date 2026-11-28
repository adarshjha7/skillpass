# SkillPass: certificate issuance and verification

SkillPass decides who qualifies for a certificate, gets the certificate to the candidate's phone reliably, and lets anyone (a person or a machine) check that it is genuine, even while parts of the system are failing.

- **Run it:** `docker compose up -d --build` brings up the whole system with demo data. The full guide is in [SETUP.md](SETUP.md).
- **Test it:** `npm test` runs the unit tests. `npm run test:e2e` runs the end-to-end tests that prove the eleven "moments", including the failure ones, against the running stack.
- **Read more:** [DEPLOYMENT.md](DEPLOYMENT.md) is the production plan. [docs/openapi.yaml](docs/openapi.yaml) documents every endpoint, the webhooks and the rate limits. [docs/EVENTS.md](docs/EVENTS.md) is the catalogue of events the services exchange.

---

## 1. Requirements note

The brief from the programme office was informal. These are the requirements I worked from. Where the brief was unclear, the **decision** I took and its reason follow the requirement.

### Who and what

| # | Requirement | Notes / decision where the brief was unclear |
|---|---|---|
| R1 | A centre creates a batch for one course and adds candidates from its existing spreadsheet (CSV or XLSX). | Columns: `enrolment_no, name, phone, attendance_pct, theory_marks, practical_marks`, with common header aliases accepted. Up to 2,000 rows per upload. |
| R2 | An upload is **all-or-nothing**. Every bad row is reported with its row number, column, value and reason. | **Decision:** a single bad row rejects the whole file, so a half-uploaded batch can never be submitted by mistake. The centre fixes the spreadsheet and uploads it again. |
| R3 | The centre sees who qualifies and why before it submits. | A live preview against the *current* rule version, listing each criterion that passed or failed. |
| R4 | Course rules (minimum attendance, marks, practical, overall percentage) are **data**, edited by the state office and **versioned**. | Rules are a list of criteria, each `field op value` (`attendancePct >= 75`). Fields: attendance, theory, practical, theory %, practical % and total %. A rule version is immutable: changing a rule creates version n+1. |
| R5 | A batch is judged by the rule version in force **when it is submitted**. That version is recorded on every candidate evaluation, every vote and every certificate. | **Decision:** the rule is pinned at submission, not at batch creation and not at approval. A batch that is sent back and resubmitted is judged again under the rule in force at resubmission, because the centre has changed its data. |
| R6 | District review needs **more than one officer to agree**. | **Decision:** a quorum of 2 by default (configurable, never below 2). Each batch is *assigned* to the quorum's number of available officers in its district. Only assignees can vote. **One** reject or send-back from an assignee ends the stage, because a single officer spotting a problem is enough to stop it. |
| R7 | Big batches get extra scrutiny from a quality team. | **Decision:** batches with at least 50 candidates (configurable) go DISTRICT → QUALITY → STATE. Smaller batches go DISTRICT → STATE. One quality member's approval is enough. |
| R8 | The state office has the final say. | One state officer's approval issues the batch. The state office can also **override** a non-qualifying candidate (reason of at least 10 characters, recorded and attributed). Overrides are allowed only for the state office. |
| R9 | Reviewers can approve, reject (final) or send back (the centre fixes and resubmits) with a reason. | A reason is mandatory for reject and send-back. A resubmission is a new *revision* of the same review case, and earlier votes do not count towards it. |
| R10 | An officer can hand their queue to a colleague while away. A hand-over that has ended gives no rights. | **Decision:** hand-overs stay within the same district and last at most 90 days. Pending assignments move to the colleague **immediately**. Votes cast through a hand-over are recorded as "on behalf of". The authority is checked *when the officer acts*, so it stops the moment the hand-over ends, even before the scheduler moves the work back. If the colleague already reviews that batch, a third officer gets it, because one person must not hold two votes. |
| R11 | Nothing sits untouched past its deadline. | **Decision:** every stage has a configurable deadline (48 h district, 24 h quality and 24 h state by default). On the first breach at district stage, the pending work moves to other available officers. On a second breach, when nobody is available, or when quality or state stage is overdue, the batch is **escalated** to the state office's "stuck" list with a reason. |
| R12 | Every qualifying candidate gets exactly one certificate on their phone, by WhatsApp or by SMS if WhatsApp keeps failing. | **Decision:** at most 3 WhatsApp attempts, then up to 5 SMS attempts, then FAILED (shown on the stuck list, retryable). "Exactly one" means one certificate, with one number and one message, per candidate. See §5 for the one trade-off. |
| R13 | A candidate can download the certificate and ask for a name correction. | **Decision:** candidates have no accounts. The WhatsApp/SMS message carries a **private, unguessable link** (an HMAC token per certificate) to view or download the certificate and request a correction. Corrections cover the name only, and one request can be pending per certificate. |
| R14 | Once a correction is approved, the new certificate is valid and the old one shows as replaced and points to the new one. | The new certificate gets a **new number**. The old one becomes REPLACED with `replacedBy`. Both changes happen in one transaction, and nothing is deleted. |
| R15 | Anyone can verify a certificate without logging in, including through the QR code. | **Decision (privacy):** looking up a number alone shows the status, course, centre, date and a **masked** name (`R*** K****`). The QR code also carries a verification code printed on the document, which shows the full name, because whoever scans it is holding the certificate anyway. No phone number or enrolment number is ever shown. |
| R16 | Partner portals verify up to 1,000 certificates per request with an API key, within a fair usage limit. | They submit a number plus, optionally, the name they hold, and get the status plus `nameMatch: true/false`, never the name itself. Limits: a token bucket per key (default 20,000 lookups/min, burst 5,000; each lookup costs 1), 1,000 items per request, 4 concurrent requests per key per instance. |
| R17 | Partners get a **signed** notification when a certificate *they checked* is cancelled or replaced, even if they are offline for hours. | HMAC-SHA256 over `timestamp.body` (Stripe-style). Retries use exponential backoff for up to 72 h, then the delivery is marked DEAD and shown on the stuck list (retryable). The delivery id stays stable across retries so the partner can drop duplicates. |
| R18 | Everyone sees changes as they happen, without refreshing. | Server-Sent Events. Staff receive the events in their scope (centre or district). Public and candidate pages receive status changes for the one certificate they are looking at. |
| R19 | Every decision is traceable to who, when and under which rule. | Every event carries an actor, a time, a trace id and the rule version. An immutable activity log stores them with personal data redacted, and you can trace by batch, certificate, message or trace id. |
| R20 | Verification must keep working when other parts fail. | It is its own service with its own read model (Postgres plus a Redis cache) and no runtime dependency on any other service. It starts even when the broker is down. |

### What I built first, and why

I built the **core pipeline first**: rules → evaluation → multi-stage approval → idempotent issuance → delivery → verification projection → revocation fan-out. I built it with correctness under concurrency, duplicates and crashes, and an end-to-end test for each moment. Those properties are what make the system trustworthy, and they are what the evaluation ranks first.

The UI is deliberately plain. It is functional for every role, but I put no effort into how it looks. Breadth items I left for later are listed in §6.

---

## 2. Architecture

```mermaid
flowchart LR
  subgraph Clients
    UI["Browser UI<br/>(React + Vite)"]
    PUB["Employers / public<br/>(QR, no login)"]
    PARTNER["Partner portals<br/>(API key)"]
  end

  GW["Gateway (nginx)"]
  UI --> GW
  PUB --> GW
  PARTNER --> GW

  subgraph Services["Services: each owns its own database"]
    ID["identity<br/>users · JWT (RS256)"]
    BATCH["batch<br/>courses · versioned rules<br/>uploads · evaluation"]
    WF["workflow<br/>review cases · quorum<br/>hand-overs · SLA"]
    CERT["certificate<br/>issuance jobs · PDF/QR<br/>revoke · corrections"]
    NOTIF["notification<br/>WhatsApp → SMS<br/>receipts · retries"]
    VAPI["verification-api<br/>public · partner API"]
    VW["verification-worker<br/>read model · webhooks"]
    ACT["activity<br/>audit timeline · SSE"]
  end

  GW --> ID & BATCH & WF & CERT & NOTIF & VAPI & ACT

  BUS[("NATS JetStream<br/>stream SKILLPASS (sp.>)<br/>durable, replayable")]

  ID -- outbox --> BUS
  BATCH -- outbox --> BUS
  WF -- outbox --> BUS
  CERT -- outbox --> BUS
  NOTIF -- outbox --> BUS
  VW -- outbox --> BUS
  BUS --> BATCH & WF & CERT & NOTIF & VW & ACT

  VW --> VDB[("verification DB<br/>certificate_view")]
  VAPI --> VDB
  VAPI --> REDIS[("Redis<br/>cache + rate limits")]
  VW --> REDIS

  NOTIF <--> MOCK["WhatsApp / SMS<br/>stand-ins"]
  VW --> PORTALS["Partner webhook<br/>endpoints"]
```

The **happy path for one certificate** runs like this. Every arrow is an event published through a transactional outbox.

```
centre submits ─► batch.submitted ─► workflow: case + 2 assignments ─► review.started
officers vote ─► review.vote.recorded ×2 ─► review.stage.advanced (DISTRICT→STATE)
state approves ─► batch.approved {certifiable candidates, rule version, overrides}
certificate: one issuance job per candidate ─► PDF + row + certificate.issued (one transaction)
   ├─► notification: one message ─► WhatsApp (retry / fallback SMS) ─► notification.delivered
   ├─► verification-worker: upsert view (version-guarded) + refresh cache ─► answers VALID
   ├─► batch: status CERTIFIED once batch.certified arrives
   └─► activity: audit log + real-time push to the UIs in scope
state revokes ─► certificate.revoked ─► view REVOKED ─► fan-out ─► signed webhook to each partner that checked it
```

### Service boundaries, and why they are drawn there

| Service | Owns (its own Postgres DB) | Why it is a separate service |
|---|---|---|
| **identity** | users, roles, centre and district membership | Authentication changes rarely and is security-sensitive. It holds the only **private** signing key. Every other service verifies JWTs locally with the public key, so there is no runtime call to identity on any request. |
| **batch** | courses, **rule versions**, batches, candidates, evaluations | Eligibility is decided where the data arrives. Rules and evaluation sit in the same database, so "this candidate qualified under rule v3" is written in the same transaction as the evaluation itself. |
| **workflow** | review cases, assignments, votes, overrides, hand-overs, review policy | The human decision process has its own lifecycle, concurrency hot spots (simultaneous votes) and timers (SLA). It never needs candidate data beyond the snapshot carried by `batch.submitted`. |
| **certificate** | certificates, PDF files, issuance jobs, corrections | This is the system of record for certificates. The uniqueness guarantees ("one valid certificate per person per course", "no shared numbers") live as **database constraints** in one place. PDF generation is CPU-heavy and scales separately. |
| **notification** | messages, provider attempts | Slow, unreliable third parties are isolated here. A WhatsApp outage backs up only this service's queue and never holds up approvals or verification. |
| **verification** (api + worker) | read model, partners, partner checks, webhook deliveries | This must stay up when everything else is down, so it has **no runtime dependencies** on other services. The *api* answers from its own Postgres and Redis. The *worker* builds the read model and sends webhooks. They run as separate containers from one image, so a webhook backlog cannot slow lookups down. |
| **activity** | immutable audit log (redacted), SSE connections | A cross-cutting reader of *every* event. It provides the end-to-end trace and the real-time push without coupling either concern into the domain services. |
| **mock-providers** | in-memory | Stand-ins for WhatsApp, SMS and partner portals, which fail, time out, report late and go offline. Their behaviour is adjustable at runtime. |

I chose not to make rules a separate service. Evaluation needs the rules synchronously and atomically, and splitting them would add a network hop and a consistency problem without giving independent scaling.

### Events

All events share one envelope (`id`, `type`, `aggregate{type,id,version}`, `refs`, `scope`, `actor`, `traceId`, `causationId`, `data`). The full catalogue, with payloads, is in [docs/EVENTS.md](docs/EVENTS.md).

| Producer | Events | Consumers |
|---|---|---|
| identity | `identity.user.registered` | workflow (reviewer roster) |
| batch | `batch.submitted`, `course.rules.published` | workflow |
| workflow | `review.started`, `review.vote.recorded`, `review.stage.advanced`, `review.reassigned`, `review.escalated`, `review.override.recorded`, `batch.returned`, `batch.rejected`, `batch.approved`, `delegation.started/ended` | batch (status), certificate (`batch.approved`) |
| certificate | `certificate.issued`, `certificate.revoked`, `certificate.replaced`, `certificate.issuance.skipped`, `batch.certified`, `correction.requested/approved/rejected` | notification (`issued`), verification (`issued/revoked/replaced`), batch (`batch.certified`) |
| notification | `notification.sent/delivered/fallback/failed` | activity |
| verification | `partner.webhook.delivered/dead`, `verification.status.changed` (after its read model changed) | activity (real-time push to public pages) |

The activity service consumes everything.

---

## 3. Key technical decisions

| Decision | Why |
|---|---|
| **NATS JetStream** as the broker | I needed durable, at-least-once delivery with explicit acks, redelivery with backoff, competing consumers for horizontal scale, de-duplication of publishes (`Nats-Msg-Id`) and **replay from the start of the stream**, which rebuilding verification (moment 11) depends on. Kafka also does this but is heavier to run locally and to operate. RabbitMQ has no replay. JetStream is a single 20 MB binary with file storage. |
| **Transactional outbox** in every producer | A state change and the event describing it commit in **one** Postgres transaction. A relay publishes them afterwards, safely across replicas (`FOR UPDATE SKIP LOCKED`), with the event id as the broker de-duplication key. An approval can therefore never be lost when a service dies between commit and publish (moment 6), and no event is ever emitted for a change that rolled back. The outbox is never pruned: it is also each service's own append-only event log, and it can be republished if the broker loses data. |
| **Inbox (`processed_events`)** in every consumer | `(consumer, event_id)` is inserted in the same transaction as the handler's writes. A redelivered event finds the row and is skipped. This gives exactly-once *effects* on top of at-least-once delivery ("never acted on twice"). |
| **Aggregate versions** on events | Consumers ignore stale or out-of-order events. Workflow case versions guard batch status, and certificate versions guard the verification view (`… ON CONFLICT DO UPDATE … WHERE version < excluded.version`). Replay is therefore idempotent and converges to the same state whatever the order. |
| **Event-carried state** for certificates | Each certificate event carries the full snapshot, so the verification projection never calls back into the certificate service and can be rebuilt from events alone. |
| **Row lock on the review case** (`SELECT … FOR UPDATE`) and a **unique vote constraint** | Simultaneous approvals are serialised. Exactly one transaction sees the quorum reached and advances the stage, and the database refuses a second vote by the same person (moment 3). |
| **Durable issuance jobs with leases** instead of in-memory work | `batch.approved` creates one job row per candidate. Workers lease them with `SKIP LOCKED`. The PDF, the certificate row, the `certificate.issued` event and "job done" commit together. A worker that crashes leaves an expired lease, never a half-made certificate. Partial unique indexes are the final backstop: `(batch_id, candidate_id)` and `(enrolment_no, course_code) WHERE status='VALID'` (moment 5). |
| **Idempotency keys to providers**, saved *before* the call | A timed-out call may have been delivered, so it is retried **with the same key** and the provider drops the duplicate. A new key is used only after a definitive failure (an error, or a "failed" receipt). A missing receipt is resolved by polling the provider's status (moment 4). |
| **Fan-out after commit** for partner webhooks | A partner check is recorded *before* the partner's read, and the revocation fan-out runs only *after* the view change has committed. Every partner that could have seen "valid" is therefore guaranteed to be notified, with no race window (moment 7). |
| **Verification as a separate API and worker**, plus DB pool bulkheads | Public, partner and admin traffic use separate connection pools. Per-key token buckets live in Redis (and fall back to in-memory if Redis is down), and in-flight requests are capped per key. A greedy portal therefore gets a 429 and cannot slow anyone else down (moment 10). The cache only ever holds newer versions (an atomic Lua compare), and a failed cache refresh is queued for retry, so a cancelled certificate cannot linger as "valid". |
| **Rebuild into a shadow table, swap, then catch up** | The read model is rebuilt from the JetStream stream without taking verification offline, and the result is identical by construction (moment 11). |
| **RS256 JWTs** verified locally | Only identity can mint tokens. The algorithm is pinned (no `none`, no HS256 confusion), and the issuer and audience are checked. |
| **Drizzle ORM** with generated SQL migrations | Migrations are plain, reviewable SQL, run at start-up under a Postgres advisory lock so many replicas can start together. Partial unique indexes and `SKIP LOCKED` are expressed directly. |
| **Express + TypeScript**, one shared library (`packages/common`) | The outbox, inbox, bus, auth, HTTP errors and tracing are written once. Each service stays small and readable. |
| **Server-Sent Events** for real-time updates | One-way pushes are enough for this. SSE passes through ordinary proxies and reconnects by itself. Pushes are *hints* (type plus ids, no personal data), and the page refetches through the authorised API. |

---

## 4. Observability and tracing

- **Trace id end to end.** The gateway or the first service assigns an `x-trace-id`. It is stored on every event (`traceId`, plus `causationId` for "this event was caused by that one"), so a consumer's work runs under the trace of the event that caused it.
- **Structured JSON logs** (pino) with `service`, `instance` and `traceId` on every line. `docker compose logs | grep <traceId>` follows one request across services.
- **Activity timeline:** `GET /api/activity/timeline?batchId=…` (or `certificateNumber`, `messageId`, `traceId` and so on) shows everything that happened, across all services, in order, with actor and rule version. The UI exposes this under **Trace**, and on every batch and case page.
- **Metrics:** every service exposes `/metrics` (Prometheus): HTTP latency, events published and consumed by outcome, pending issuance jobs and default process metrics.
- **Health:** `/health/live` and `/health/ready`, where readiness checks the database and the broker.

---

## 5. Correctness guarantees, and the one trade-off

| Must never happen | How it is prevented | Proven by |
|---|---|---|
| Acting at a step that isn't yours, or as someone else (including through an ended hand-over) | Stage→role check, ACTIVE assignment required at district stage, delegation validity re-checked at action time, signed JWTs | `02-approvals`, `06-sla-and-handover` |
| Two valid certificates per person and course, or a shared number | Partial unique index on `(enrolment_no, course_code) WHERE VALID`, unique `number`, random 8-char Crockford numbers | `03-issuance`, unit tests |
| Certificate without qualifying or a recorded override | Overrides recorded with reason and actor; issuance worker re-checks (`NOT_QUALIFIED_WITHOUT_OVERRIDE` → skipped) | `02-approvals` |
| A cancelled or replaced certificate showing as genuine | Only `VALID` is ever reported valid (any other or unknown status → not valid); version-guarded cache; the cache refresh is retried after a failure | `04-resilience` (moment 7), `05-corrections`, unit tests |
| An event lost or acted on twice | Outbox + JetStream ack/redelivery + inbox table + versions | `04-resilience` (kill/stop tests), `03` (crash test) |
| A stranger getting someone's certificate or personal data | HMAC candidate links, masked names, `nameMatch` instead of the name, no phone or enrolment number in public or partner responses, PII redacted from the audit log | `05-corrections`, `07-partner-api` |
| An untraceable decision | Actor, time, rule version and on-behalf-of on every vote and event; immutable log | `01`, `05`, `06` |

**Trade-off (delivery):** a WhatsApp message whose delivery receipt arrives *after* the receipt window (15 s locally, minutes in production) *and* after three status polls is treated as undelivered, and falls back to SMS. In that rare case the candidate gets the same certificate (same number) on both channels. I chose this over the alternative, where the candidate might get nothing.

---

## 6. Known bugs, limitations and next steps

These are honest about what is not done.

- **Mock providers are in memory.** Restarting `mock-providers` clears their inboxes, so the "phone" history resets.
- **Candidate links do not expire**, and there is no OTP login for candidates. The next step is short-lived links plus OTP to the registered phone for re-issuing a link.
- **Partner webhook secrets are stored in plaintext** in the verification DB, because they are needed to sign. In production they would be envelope-encrypted with KMS (see DEPLOYMENT.md).
- **The login brute-force guard is per instance and in memory.** In production it would move to Redis or a WAF.
- **PDFs are stored in Postgres** (`bytea`) for local simplicity. In production they go to object storage (S3) and are served through short-lived signed URLs.
- **There is no distributed tracing backend** (OpenTelemetry/Jaeger). I used trace ids in logs and events, plus the activity timeline, instead. Adding OTel exporters is a mechanical next step.
- **The projection rebuild runs inside the admin request, applying one event per database round trip** (about 15 s for 3,000 stream events locally). That is fine for tens of thousands of certificates. Millions would need a background job with batched upserts and progress reporting.
- **SSE pushes are best-effort.** A browser that is disconnected while an event happens doesn't replay it. Pages refetch on the next event or on navigation.
- **Hand-overs are within the same district only**, and start immediately (they cannot be scheduled for a future date).
- **Users are seeded.** There is no user-management UI or API beyond listing.
- **XLSX parsing is covered only by manual testing.** The unit tests use CSV.
- **The upload preview is not stored.** The centre's "who qualifies" view is recomputed on every read, against the current rule.

---

## 7. AI usage

I built this with an AI coding assistant (Claude Code), used for scaffolding, first drafts of services, tests and documents.

I checked its output as follows:

- **I read every file**, and redesigned the parts where the first draft was wrong or unclear.
- **I ran the type checker** (`npm run typecheck`, `strict`) on every service, plus the unit tests (`npm test`).
- **I ran the end-to-end suite against the real containers.** It exercises concurrency (simultaneous votes), crashes (`process.exit` mid-batch, `docker compose kill`), outages (stopping Postgres-backed services, Redis and NATS) and flaky providers.
- **Things the review and test runs caught and I fixed:**
  - A lease timestamp was being overwritten by a generic update helper.
  - A delivery receipt could race a timed-out provider call and overwrite `DELIVERED`.
  - A duplicate vote returned 403 instead of 409 after the stage had advanced.
  - The seed data broke a course's practical-mark limit.
  - The verification API waited for the broker at start-up, which defeated its independence.
- **A real-browser walkthrough** (headless Chrome, every role, 31 checks, failing on any JavaScript error) found three more issues, all fixed and now covered by tests:
  - The centre's batch list always showed **0 candidates**: a SQL subquery referenced an unqualified `id` that Postgres resolved to the wrong table.
  - Public pages were pushed "status changed" **before** the verification read model had applied the change, so a fast refetch could still show the old answer. Pushes now come from `verification.status.changed`, which is emitted in the same transaction as the read-model change.
  - **The projection rebuild could stop early on a large stream.** Slow work inside a fetch let the pull expire, and the client ended the batch silently. The rebuild then swapped in a partial table. Now each batch is drained before processing, the replay must account for every event the server reported pending, and a swap is refused if the rebuilt table is smaller than the live one.

---

## Repository layout

```
packages/common/      shared library: event envelope, outbox/inbox, JetStream bus, auth, HTTP, tracing
services/identity     users + JWT
services/batch        courses, versioned rules, uploads, evaluation
services/workflow     review cases, quorum, quality/state stages, hand-overs, SLA scheduler
services/certificate  issuance jobs, PDF/QR, revoke, corrections
services/notification WhatsApp→SMS delivery, receipts, retries, circuit breaker
services/verification public + partner API (role=api), projection + webhooks (role=worker)
services/activity     audit timeline + Server-Sent Events
services/mock-providers  unreliable WhatsApp/SMS/partner-portal stand-ins
web/                  React + Vite UI (served by nginx, which is also the gateway)
tests/                end-to-end suites (e2e/) and the demo seeder (src/seed.ts)
docs/                 openapi.yaml, EVENTS.md
infra/                postgres init (one DB + user per service), nginx, dev JWT keys
```
