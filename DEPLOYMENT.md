# Production deployment plan

**Target load**

- 200,000 registered users, about 20,000 daily active.
- **Results-day peak:** about 800 batches approved in one hour, which means about 60,000 PDFs and 60,000 messages.
- **Partner API:** about 50 portals, up to 2,000,000 lookups a day, arriving in bursts.

**Region:** AWS `ap-south-1` (Mumbai), across 3 availability zones. The data is personal data of Indian residents (DPDP Act), so it stays in an Indian region. A cold copy of the backups goes to `ap-south-2` (Hyderabad).

## 1. Architecture

```mermaid
flowchart TB
  subgraph Edge
    CF["CloudFront<br/>(UI static + /v/* cache bypass)"]
    WAF["AWS WAF<br/>(bot control, IP rate rules, body size)"]
    ALB["Application Load Balancer"]
  end
  Users["Centres · officers · state office"] --> CF
  Public["Employers / QR scans"] --> CF
  Portals["~50 partner portals"] --> WAF
  CF --> WAF --> ALB

  subgraph EKS["EKS cluster (3 AZ) — one Deployment per service, HPA on each"]
    ID[identity ×2]
    BATCH[batch ×2]
    WF[workflow ×2]
    CERTAPI[certificate-api ×2]
    CERTW[certificate-worker ×2..40<br/>KEDA on pending jobs]
    NOTIF[notification ×2..20<br/>KEDA on due messages]
    VAPI[verification-api ×3..30<br/>HPA on CPU/RPS]
    VW[verification-worker ×2..6]
    ACT[activity ×2]
    NATS[(NATS JetStream<br/>3-node cluster, R3 stream<br/>gp3 volumes)]
  end
  ALB --> ID & BATCH & WF & CERTAPI & NOTIF & VAPI & ACT

  subgraph Data
    RDSW[(Aurora PostgreSQL<br/>cluster A: identity, batch, workflow, activity)]
    RDSC[(Aurora PostgreSQL<br/>cluster B: certificate, notification)]
    RDSV[(Aurora PostgreSQL<br/>cluster C: verification<br/>+2 read replicas)]
    REDIS[(ElastiCache Redis<br/>cluster mode, 2 shards × 1 replica)]
    S3[(S3 certificates bucket<br/>SSE-KMS, Object Lock)]
    ARCH[(S3 event archive<br/>JetStream → Parquet)]
  end

  ID & BATCH & WF & ACT --> RDSW
  CERTAPI & CERTW & NOTIF --> RDSC
  VAPI & VW --> RDSV
  VAPI & VW --> REDIS
  CERTW --> S3
  CERTAPI -- presigned URLs --> S3
  NATS --> ARCH
  NOTIF --> WA["WhatsApp BSP"] & SMS["SMS gateway (2 vendors)"]
  VW --> Portals
```

The event flow is the same as in the README: every producer writes to its own transactional outbox, a relay publishes to JetStream, and consumers run as durable pull consumers with an inbox table.

## 2. Where each component is hosted, and why

| Component | Hosting | Why |
|---|---|---|
| Services | **EKS** (managed Kubernetes) on Graviton (`m7g`) nodes, plus a Karpenter node pool for bursts | Each service is an independent Deployment with its own HPA and KEDA scaler. Karpenter adds nodes in about a minute on results day and removes them afterwards. ECS Fargate would also work; I chose EKS because NATS JetStream runs well as a StatefulSet next to the services, and KEDA can scale workers on queue depth. |
| NATS JetStream | 3-node StatefulSet with stream replication factor 3 and gp3 EBS volumes, spread over 3 AZs | The cluster survives losing an AZ, and the stream keeps the replayable record of what happened. Managed alternative: Synadia Cloud. Events are also archived to S3 every night, so the history does not depend on broker retention. |
| Postgres | **Aurora PostgreSQL**, split into 3 clusters by load profile; one database plus one credential per service | Services own their data. Clusters are grouped so that the issuance write burst (cluster B) can never starve verification (cluster C). Aurora gives Multi-AZ, fast failover (under 30 s) and read replicas for verification. |
| Redis | **ElastiCache** for Redis, cluster mode, Multi-AZ | Holds the verification cache and the shared rate-limit buckets. Nothing in it is a source of truth, so a restart costs only latency. |
| Certificate PDFs | **S3**, private bucket, SSE-KMS, Object Lock (governance mode) and versioning | Certificates must never be silently altered. Files are only ever served through short-lived presigned URLs. |
| UI and edge | **CloudFront + WAF + ALB** | The static UI is cached at the edge. WAF absorbs abusive traffic before it reaches the cluster. |
| Secrets | **Secrets Manager** for DB credentials and provider tokens; **KMS** for the JWT signing key and webhook secrets | Only identity can use the signing key. Webhook secrets are envelope-encrypted and decrypted only by the verification worker. |
| Observability | **Amazon Managed Prometheus + Grafana**, **CloudWatch Logs** (or Loki), OpenTelemetry collector | All services already export `/metrics` and JSON logs with trace ids. |

## 3. Scaling

### Horizontal scaling

Every service is stateless. Its state lives in Postgres, JetStream or Redis, so every service scales horizontally:

- **Consumers** share a durable JetStream consumer, so each event is handled by exactly one replica.
- **Workers** (issuance, delivery, webhooks, SLA scheduler, outbox relay) claim work with `FOR UPDATE SKIP LOCKED` leases. Adding replicas adds throughput and never causes double work. Any instance can be killed at any moment: its leases expire and the work is picked up elsewhere.

### Results-day arithmetic

**PDFs.** 60,000 PDFs in an hour is about 17 per second on average. Approvals cluster, so I plan for **100 per second**.

- One PDF (pdfkit plus QR code) takes about 40–60 ms of CPU, so one vCPU does about 20 per second.
- KEDA scales `certificate-worker` on `issuance_jobs_pending`, at 1 pod (1 vCPU, 4 concurrent jobs) per 500 pending jobs, up to 40 pods. 40 pods give about 800 per second.
- The backlog from 800 batches (60,000 jobs) clears in **under 5 minutes** once nodes are up (about 2 minutes).

**Messages.** 60,000 messages need about 17 per second.

- WhatsApp Business Platform throughput depends on the BSP tier (standard is 80 messages per second per number). Use 2 sender numbers for headroom.
- Notification workers are I/O-bound: 8 concurrent sends per pod, 2–20 pods scaled on due messages.
- The **real limit at peak is the providers**, not the system. If WhatsApp throttles (429), the circuit breaker and backoff slow us down gracefully, and the backlog drains at the provider's rate while SMS fallback carries the failures.

**Verification.** 2 million lookups a day is about 23 per second on average. Bursts can reach 50 times that, so I plan for **1,500 lookups per second**.

- A 1,000-item bulk request is one indexed `WHERE number = ANY(...)` query (about 5–15 ms) against an Aurora read replica.
- Public lookups are about 95% Redis hits.
- `verification-api` runs 3–30 pods on HPA (CPU and RPS).
- The writes generated by partner checks (`partner_checks` upserts) are batched per request.

**What limits throughput at peak, in order:**

1. WhatsApp and SMS provider rate limits.
2. PDF CPU (solved with workers).
3. Aurora write IOPS on cluster B: about 60k certificate inserts plus 60k outbox rows plus 120k job updates in an hour, roughly 70 writes per second. That is comfortable for `db.r6g.xlarge`.
4. JetStream: about 250k events per hour, trivial for NATS.

**How the backlog clears.** All work is durable: job rows, message rows and stream messages. Nothing is lost while capacity catches up. KEDA scales on depth, workers drain in FIFO order, and SLA timers are unaffected because review deadlines are in hours. The dashboard shows a "pending issuance / pending delivery" burn-down.

## 4. Failure handling

| Failure | What happens | Recovery |
|---|---|---|
| **A service crashes** | Kubernetes restarts it, and other replicas keep serving. Uncommitted work rolls back. Leased jobs and messages are re-claimed after their lease (30 s). Unacked events are redelivered and deduplicated by the inbox. | Automatic. Alert if the restart rate exceeds 3 in 10 minutes. |
| **Broker (NATS) outage** | Users keep working: every write commits locally with its event in the outbox. Outbox relays retry. Verification keeps answering from its own read model, but cancellations made during the outage reach it only after recovery. Alert if outbox lag grows. | When NATS returns, the relays flush in order and consumers catch up. Broker message ids deduplicate republished events. If the stream itself is lost, restore from the S3 archive and run `republishOutbox` per service. |
| **Redis restart** | The verification cache is cold, so lookups go to Postgres (read replicas absorb the load). Rate limiting falls back to per-pod in-memory buckets, so limits become per pod for a few minutes. Failed cache refreshes are queued in Postgres and retried. | Automatic: the cache warms on reads. |
| **WhatsApp outage** | Calls fail, the circuit breaker opens after 5 consecutive failures, and new messages go straight to SMS. A half-open probe every 30 s detects recovery. | Automatic. Status page alert. |
| **SMS outage** (WhatsApp also failing) | Messages back off exponentially (up to 5 minutes between attempts), and after 5 SMS attempts they are marked FAILED and listed on the stuck dashboard. Production uses **two SMS vendors** behind the same interface, with failover by circuit state. | Bulk "retry failed" from the state office console once the vendor is back. |
| **Partner webhook down for a day** | Deliveries retry with exponential backoff capped at 1 hour, for up to 72 hours. Other partners are unaffected because deliveries are per-partner rows with leases. After 72 hours a delivery is marked DEAD, the state office is alerted and can replay it. The partner can also re-verify at any time: the API is always the source of truth. | Automatic; manual replay after that. |
| **Slow database** | Connection pools are bounded (bulkheads per traffic type), statement timeouts are 2 s for API reads and 10 s for workers, and circuit breaking returns 503 with Retry-After rather than piling up requests. Verification serves from Redis when Postgres times out (`degraded: true`), and never guesses VALID. Workers slow down without losing anything. | Aurora auto-scales its read replicas; Performance Insights alerts fire. |
| **AZ loss** | Pods are spread across 3 AZs. Aurora fails over in under 30 s, NATS R3 keeps quorum, and ElastiCache promotes a replica. | Automatic. |

## 5. Partner API protection

- **Keys.** Each portal gets a key of the form `spk_<prefix>_<32 random bytes>`. Only a SHA-256 hash is stored, and the key is shown exactly once. Keys can be rotated with an overlap window (two hashes active for 7 days) and revoked instantly. The prefix identifies the key in logs.
- **Rate limits.**
  - A token bucket per key in Redis, with cost equal to the number of certificates looked up. Default: 20,000 per minute, burst 5,000, configurable per partner by contract.
  - At most 1,000 items per request and at most 4 in-flight requests per key per pod.
  - Over the limit, a portal gets `429` with `Retry-After` and is not served further.
  - WAF adds per-IP limits and body-size caps in front of everything.
- **Isolation.** Partner traffic has its own database pool and its own read replica, so a burst from one portal cannot slow the public page or other partners.
- **Abuse detection.** A high ratio of NOT_FOUND lookups per key suggests number enumeration: an alert fires and the key is auto-throttled. Certificate numbers are random (about 10^12 per year), and responses never contain names, phones or enrolment numbers (only `nameMatch`).
- **Optional hardening per partner:** IP allowlists and mTLS.
- **Webhooks.**
  - Signed with HMAC-SHA256 over `timestamp.body`, with a 5-minute replay window.
  - Each delivery has a stable delivery id for de-duplication.
  - Webhooks are sent only to the HTTPS URL registered by the state office, from fixed egress IPs (NAT gateway EIPs) that partners can allowlist.

## 6. Certificate file storage and access control

- PDFs are written by certificate workers to `s3://skillpass-certificates/<yyyy>/<certificateId>.pdf`. The bucket blocks all public access, is encrypted with SSE-KMS, and has versioning plus Object Lock, so a stored certificate cannot be overwritten or deleted inside its retention period.
- Nobody gets direct bucket access. The candidate link (an HMAC token) and staff access (JWT plus scope check) are validated by the certificate API, which then returns a **presigned URL valid for 5 minutes**.
- A replaced certificate's file stays available to the candidate and the state office, marked "superseded", and is never served as current.
- Lifecycle: files move to S3 Glacier Instant Retrieval after 1 year and are kept for 10 years (records policy).

## 7. Monitoring and alerting

**Dashboards (Grafana):**

- **Pipeline:** submissions, approvals, pending issuance jobs, messages by status and channel, webhook deliveries.
- **Verification:** RPS, p50 and p99 latency, cache hit ratio, 429s per partner.
- **Infrastructure:** database, Redis and NATS health.

| Alert | Condition | Severity |
|---|---|---|
| Outbox lag | unpublished outbox rows > 1,000 or older than 2 min, any service | Page |
| Consumer lag | JetStream `num_pending` > 10,000 or growing for 10 min | Page |
| Dead letters | any new `dead_letters` row | Ticket |
| Verification availability | 5xx > 0.5% or p99 > 500 ms for 5 min | Page |
| Issuance stalled | `issuance_jobs_pending` > 0 and not decreasing for 10 min | Page |
| Delivery failures | FAILED messages > 1% per hour; WhatsApp circuit open > 5 min | Page |
| SLA | any case escalated; overdue cases > 20 | Ticket to the state office |
| Webhooks | DEAD deliveries > 0; any partner failing for more than 6 h | Ticket |
| Security | 401/403 spikes per key or IP; NOT_FOUND ratio per partner > 50% | Page |

**Tracing:** every request and event carries a `traceId`. In production an OpenTelemetry collector ships spans and logs, and the activity timeline remains the business-level trace ("what happened to this batch").

## 8. Rough monthly cost (USD, ap-south-1)

| Item | Sizing | ≈ $/month |
|---|---|---|
| EKS control plane | 1 cluster | 75 |
| Compute (baseline) | 6 × m7g.large on-demand plus spot for bursts | 420 |
| Compute (results-day bursts) | Karpenter spot, about 10 hours a month | 60 |
| Aurora PostgreSQL | 3 clusters: r6g.large writers + 1–2 readers, Multi-AZ, storage + I/O | 1,100 |
| ElastiCache Redis | 2 shards × cache.r7g.large, with replicas | 330 |
| NATS JetStream | 3 × gp3 100 GB volumes (nodes are in the compute line) | 30 |
| S3 + CloudFront + data transfer | about 150k PDFs a month (~30 GB), UI | 60 |
| ALB + WAF + NAT gateways | 3 AZ | 200 |
| Observability | Managed Prometheus/Grafana + logs | 200 |
| Backups, KMS, Secrets Manager | | 50 |
| **Infrastructure subtotal** | | **≈ 2,500** |
| WhatsApp utility messages | about 15k–75k a month at about $0.0014 | 20–110 |
| SMS fallback | about 20% of messages at about $0.002 | 10–30 |

**Trade-offs behind these numbers**

- **Three Aurora clusters instead of one** costs about $700 more a month. It buys isolation: the issuance burst cannot slow verification, which was the thing that failed last results day. Consolidating to one cluster is the first saving if the budget is tight.
- **Spot instances** for burst workers are safe because their work is leased and retried, and a spot reclaim simply looks like a crash.
- **Self-hosted NATS** on EKS is cheaper than a managed Kafka cluster (MSK is about $600/month), and its feature set fits the need. The cost is operating it ourselves (upgrades, backups). Synadia Cloud is the managed fallback.
- **Messaging fees** are small. Engineering time, not infrastructure, is the dominant cost.
