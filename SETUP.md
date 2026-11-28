# Local setup guide

This guide takes you from a fresh clone to a running system with demo data and passing tests.

## Prerequisites

- **Docker Desktop** (or Docker Engine with Compose v2), with about 4 GB of RAM free.
- **Node.js 20 or later** and npm. You need these only to run the tests from your machine; the system itself runs entirely in containers.
- Free ports: 8080 (UI and gateway), 4001–4007 and 4010 (services, exposed for debugging and tests), 5432, 6379, 4222 and 8222.
  - If port 8080 is taken, run everything with `WEB_PORT=8090` (or any free port) set in your shell.

## 1. Start everything (one command)

```bash
docker compose up -d --build
```

The first build takes a few minutes; later builds take seconds. The command starts:

- Postgres, Redis and NATS JetStream
- the services: identity, batch, workflow, certificate, notification, verification-api, verification-worker and activity
- the stand-in WhatsApp/SMS/partner providers
- the web UI and gateway
- a one-shot `seed` container that loads demo data through the real APIs

Watch the demo data load:

```bash
docker compose logs -f seed
```

When the log prints **"Demo data ready."**, open <http://localhost:8080/login>.

Every demo account uses the password **`password`**. Click any account on the login page to sign in.

| Account | Role | What to look at |
|---|---|---|
| `centre.pune` / `centre.nashik` | Training centre | Batches, spreadsheet upload, "who qualifies and why", send for approval, live status |
| `officer.pune1..3`, `officer.nashik1..3` | District officers | "Waiting for me", approve / send back / reject, hand over the queue |
| `quality1`, `quality2` | Quality team | Large batches (50 or more candidates) |
| `state1`, `state2` | State office | Final approval, overrides, rules, review policy, stuck items, certificates (cancel), corrections, partner keys, trace, chaos panel |

The demo data contains:

- a certified batch with real certificates
- a batch waiting for district review
- a draft batch
- a 60-candidate batch at quality review
- a partner key (printed in the seed log)

### Public and candidate pages

These pages need no login:

- Verify a certificate: <http://localhost:8080/verify>. The seed log prints a ready-made link.
- The candidate's private link arrives "on their phone", which is the stand-in provider. To see it:
  ```bash
  curl -s localhost:4010/phones           # every phone and what it received
  curl -s localhost:4010/phones/%2B91XXXXXXXXXX/inbox   # one phone; the message contains the link
  ```

### Partner API in one line

Use the key printed by the seeder:

```bash
curl -s localhost:8080/api/verification/partner/v1/verifications \
  -H "x-api-key: spk_…" -H 'content-type: application/json' \
  -d '{"certificates":[{"number":"SP-2026-XXXXXXXX","candidateName":"Ravi Kumar"}]}'
```

## 2. Run the tests

Install the dependencies first:

```bash
npm ci
```

**Unit tests** cover the rule engine, upload validation, signatures, rate limiting, the circuit breaker, verification answers and identifiers. They need no containers:

```bash
npm test
```

**End-to-end tests** run against the stack from step 1, and must be run from the host because they stop and start containers:

```bash
npm run test:e2e
# if you used another port:  WEB_PORT=8090 npm run test:e2e
```

The suites take about 8–10 minutes in total. They cover:

| File | Proves |
|---|---|
| `01-intake-and-rules` | Moment 1 (bad rows: everything reported, nothing saved), moment 2 (rule versions pinned per batch and recorded on decisions) |
| `02-approvals` | Moment 3 (simultaneous approvals move the batch once), step, role and district enforcement, forged JWTs, send-back and resubmit, overrides, quality stage |
| `03-issuance-and-delivery` | Moment 4 (75 candidates, flaky WhatsApp and SMS, exactly one certificate per phone), moment 5 (worker crashes mid-batch, no gaps or duplicates), never two valid certificates per course |
| `04-resilience` | Moment 6 (approvals service killed, verification keeps answering, nothing lost), other services down, Redis down, broker down, moment 7 (cancellation and signed webhooks to an offline partner), moment 11 (read model wiped and rebuilt with identical answers) |
| `05-corrections` | Moment 8 (correction through the candidate's private link, old certificate REPLACED pointing to the new one, history kept, partner notified) |
| `06-sla-and-handover` | Moment 9 (hand-over moves the queue, ended hand-over gives no rights, overdue work reassigned and then escalated) |
| `07-partner-api` | Moment 10 (1,000 numbers per request, a greedy portal throttled, others unaffected), bad keys and inputs, no personal data leaked |

## 3. Break things and watch the rest cope

```bash
docker compose stop workflow        # approvals down: verification still answers, approved work is not lost
docker compose kill certificate     # hard crash: restarted by Docker, issuance resumes from leased jobs
docker compose stop nats            # broker down: centres can still submit (outbox), work flows when it's back
docker compose stop redis           # cache down: verification answers from Postgres
docker compose start workflow certificate nats redis
```

You can also use the **Chaos** page (signed in as `state1`) or call the providers directly:

```bash
curl -s localhost:4010/control/whatsapp -H 'content-type: application/json' -d '{"down":true}'      # WhatsApp outage → SMS
curl -s localhost:4010/control/whatsapp -H 'content-type: application/json' -d '{"failRate":0.5,"timeoutRate":0.2}'
curl -s -X POST localhost:4010/control/reset
curl -s localhost:4004/internal/chaos -H 'content-type: application/json' -d '{"crashAfterJobs":30}'  # crash the issuance worker after 30 certificates
```

## 4. Trace anything

To follow one item across all services:

- **UI:** Trace page (as `state1`), or the timeline on any batch or case page.
- **API:** `GET /api/activity/timeline?batchId=…`, `?certificateNumber=…`, `?messageId=…` or `?traceId=…`
- **Logs:** `docker compose logs | grep <traceId>`. Every log line carries the trace id.
- **Metrics:** `curl localhost:4004/metrics` (every service has `/metrics`).

## 5. Stop and reset

```bash
docker compose down        # stop, keep data
docker compose down -v     # stop and delete all data (a fresh start re-seeds)
```

## Developing without Docker (optional)

Start the infrastructure with `docker compose up -d postgres redis nats mock-providers`. Then run each service with environment variables matching `docker-compose.yml`, for example:

```bash
DATABASE_URL=postgres://batch_svc:batch_pw@localhost:5432/batch JWT_PUBLIC_KEY_PATH=infra/keys/jwt-dev-public.pem \
  npm run build -w packages/common && npm run build -w services/batch && node services/batch/dist/main.js
```

Run the UI with `npm run dev -w web`; it proxies `/api` to the gateway.
