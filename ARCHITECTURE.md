# Hookfire Architecture

Hookfire is an event-driven webhook delivery engine built around a single core idea: accepting an event and delivering it to external subscribers are fundamentally different workloads and should never share the same failure domain.

This document explains the mental models, architectural reasoning, end-to-end pipelines, data boundaries, security protocols, and engineering trade-offs across the Hookfire codebase. For local development setup, see [README.md](README.md). For production deployment procedures, see [DEPLOYMENT.md](DEPLOYMENT.md).

## 1. Core Mental Model and Design Reasoning

### Separating the Ingestion Plane from the Delivery Plane

In a naive webhook implementation, the API handler accepts an event, looks up subscribers, and sends HTTP requests before responding. That design couples internal API latency and availability directly to external networks you do not control: slow receivers stall request threads, transient 5xx responses fail caller requests, and a single broken endpoint delays every subscriber behind it.

Hookfire avoids this by splitting the system into three distinct stages:

1. **Ingestion boundary (Express API)**: Validates the schema, persists the immutable event to PostgreSQL, schedules a fan-out job in Redis, and immediately returns `201 Created`.
2. **Routing stage (Fan-Out Worker)**: Resolves active subscriptions asynchronously, creates isolated delivery records, and fans out one job per target endpoint.
3. **Execution stage (Webhook Delivery Worker)**: Signs payloads, dispatches HTTP requests concurrently with bounded timeouts, records each attempt, and drives exponential backoff retries or dead-letter handling.

### Dual-Store Responsibility Split

Hookfire divides state between PostgreSQL and Redis based on durability and access pattern:

- **PostgreSQL (durable source of truth)**: Stores everything that must survive process or cache restarts—events, endpoint configurations, encrypted signing keys, delivery state, attempt logs, and receiver idempotency keys.
- **Redis (operational coordination plane)**: Powers BullMQ job queues, retry delay timers, sliding-window rate-limiter counters, and the demo visitor counter. In production (`docker-compose.redis.yml`), Redis keeps AOF persistence (`appendonly yes`, `appendfsync everysec`) on a persistent volume so pending BullMQ jobs survive container restarts instead of leaving `PENDING` deliveries orphaned in PostgreSQL.

## 2. System Topology

```mermaid
graph LR
    Producer([Producer Client])
    Dashboard([React Dashboard])

    API[Express API]
    PG[(PostgreSQL)]
    Redis[(Redis / BullMQ)]

    subgraph Workers [Independent Worker Processes]
        direction TB
        Fanout[Fan-Out Worker]
        Delivery[Webhook Delivery Worker]
    end

    Receiver([Target Webhook Receiver])

    Producer -->|POST /events| API
    Dashboard -->|Metrics, logs, endpoints, DLQ| API

    API -->|Persist Event| PG
    API -->|Enqueue fanout-job| Redis

    Redis -->|Consume fanout-job| Fanout
    Fanout -->|Resolve active endpoints| PG
    Fanout -->|Create Delivery rows| PG
    Fanout -->|Enqueue deliver-webhook jobs| Redis

    Redis -->|Consume deliver-webhook| Delivery
    Delivery -->|Read endpoint & decrypt secret| PG
    Delivery -->|Signed HTTP POST| Receiver
    Delivery -->|Record DeliveryAttempt & status| PG
```

Running `api`, `fanout-worker`, and `webhook-worker` as separate OS processes (built from the same TypeScript codebase) allows CPU-bound signing, I/O-bound HTTP dispatch, and inbound API traffic to scale or restart independently without contending on a single Node.js event loop.

## 3. Data Model and Persistence Reasoning

PostgreSQL is accessed through Prisma 7 using `@prisma/adapter-pg` and the native `pg` pool (`api/src/lib/prisma.ts`, `api/prisma/schema.prisma`).

```mermaid
erDiagram
    Event ||--o{ Delivery : "produces"
    WebhookEndpoint ||--o{ Delivery : "targets"
    WebhookEndpoint ||--o{ EndpointSubscription : "subscribes"
    Delivery ||--o{ DeliveryAttempt : "records"

    Event {
        string id PK
        string eventType "indexed with createdAt"
        json payload
        datetime createdAt
    }

    Delivery {
        string id PK
        string eventId FK
        string endpointId FK
        string status "PENDING | SUCCESS | FAILED"
        int attemptCount "default 0"
        string latestError "nullable"
        datetime lastAttemptAt "nullable"
        datetime createdAt
        datetime updatedAt
    }

    DeliveryAttempt {
        string id PK
        string deliveryId FK "cascade delete"
        string status "PENDING | SUCCESS | FAILED"
        int attemptNumber
        string errorMessage "nullable"
        datetime startedAt
        datetime finishedAt
    }

    WebhookEndpoint {
        string id PK
        string url UK
        string secretEncrypted
        string secretIv
        string secretTag
        string previousSecretEncrypted "nullable"
        string previousSecretIv "nullable"
        string previousSecretTag "nullable"
        datetime rotatedAt "nullable"
        boolean isActive "default true"
        datetime createdAt
    }

    EndpointSubscription {
        string id PK
        string endpointId FK "cascade delete"
        string eventType "unique with endpointId"
        datetime createdAt
    }

    ProcessedWebhook {
        string id PK
        string deliveryId UK
        datetime createdAt
    }
```

### Modeling Decisions

- **Separating current state from execution history**: `Delivery` stores the current rollup (`status`, `attemptCount`, `latestError`, `lastAttemptAt`) for one `(event, endpoint)` pair, while `DeliveryAttempt` stores an append-only row for every try. This keeps paginated dashboard queries fast against a single table while preserving full retry timelines for inspection.
- **Transactional state alignment**: In `api/src/services/delivery.service.ts`, updating a `DeliveryAttempt` and its parent `Delivery` happens inside `prisma.$transaction`, preventing partial updates where an attempt succeeds or fails without updating the parent status and attempt counter.
- **Preserving audit integrity on endpoint deletion**: `EndpointSubscription` cascades on endpoint deletion, whereas `Delivery.endpointId` does not. Endpoints with existing delivery records cannot be deleted (`DELETE /endpoints/:id` rejects with HTTP 400); operators deactivate them via `isActive: false` so historical delivery logs never lose their target URL reference.
- **Normalized topic routing**: Storing subscriptions in `EndpointSubscription` with a composite unique constraint on `(endpoint_id, event_type)` allows indexed subscription lookups and transactional topic replacement on `PATCH /endpoints/:id`.
- **Database-enforced idempotency**: `ProcessedWebhook` places a unique constraint on `delivery_id`, turning concurrent duplicate delivery checks into an atomic insert rather than a racy read-then-write check.

## 4. Core Pipelines and Failure Semantics

### End-to-End Event-to-Delivery Pipeline

```mermaid
sequenceDiagram
    participant P as Producer
    participant A as Express API
    participant DB as PostgreSQL
    participant Q as Redis / BullMQ
    participant FW as Fan-Out Worker
    participant WW as Webhook Worker
    participant R as Receiver

    P->>A: POST /events { eventType, payload }
    A->>DB: Create Event row
    A->>Q: Enqueue fanout-job (jobId = event.id)
    A-->>P: 201 Created

    Q->>FW: Pull fanout-job
    FW->>DB: Query active endpoints subscribed to eventType
    loop Each matched endpoint (Promise.allSettled)
        FW->>DB: getOrCreateDelivery (PENDING)
        FW->>Q: Enqueue deliver-webhook (jobId = delivery.id)
    end

    Q->>WW: Pull deliver-webhook (concurrency 10)
    WW->>DB: Create DeliveryAttempt (PENDING)
    WW->>DB: Load endpoint & decrypt secret
    WW->>R: POST signed payload (10s timeout)

    alt Receiver returns 2xx
        R-->>WW: 200 OK
        WW->>DB: Tx: Attempt=SUCCESS, Delivery=SUCCESS
    else Transient failure & attempts remaining
        R-->>WW: 5xx / timeout / network error
        WW->>DB: Tx: Attempt=FAILED, Delivery=PENDING
        WW-->>Q: Throw Error -> exponential backoff
    else Attempts exhausted (3) or UnrecoverableError
        WW->>DB: Tx: Attempt=FAILED, Delivery=FAILED
        WW-->>Q: Move job to failed set (DLQ)
    end
```

### Why Two Queues Instead of One

Resolving subscriptions inside `POST /events` would make API ingestion latency grow linearly with the number of subscribers and expose the caller to fan-out failures. Offloading subscription resolution to `fanout-webhook` keeps `POST /events` constant-time (one DB insert and one Redis push).

Inside `api/src/processors/fanout.processor.ts`, matched endpoints run in parallel under `Promise.allSettled`. Each endpoint wraps `getOrCreateDelivery` and `enqueueWebhookJob` in `retryWithBackoff` (3 retries starting at 500ms with factor 2). If enqueuing still fails for one endpoint after retries and a `Delivery` row was created, that row is explicitly marked `FAILED` with the enqueue error so sibling endpoints continue uninterrupted.

### Deterministic Job IDs as a Coordination Primitive

Both queues reuse domain primary keys as BullMQ job identifiers (`jobId: eventId` for fan-out, `jobId: deliveryId` for delivery):

- **Queue-level deduplication**: Re-running a fan-out job uses `getOrCreateDelivery` alongside `jobId = deliveryId`, preventing duplicate queued jobs for the same delivery.
- **Direct DLQ addressing**: When a delivery fails permanently, the dashboard's retry button sends the `Delivery.id` straight to `POST /dlq/:jobId/retry`, which updates the database `Delivery` status back to `PENDING` and replays the failed BullMQ job without maintaining a separate job-ID mapping table. When the worker picks up the job and begins the new attempt, `createDeliveryAttempt` confirms `Delivery.status` is `PENDING` throughout execution.

### Transient vs. Unrecoverable Failures

Not all failures benefit from retrying:

- **Retryable errors**: HTTP timeouts (10s limit on Axios), 4xx/5xx receiver responses, network errors, and inactive endpoints (`isActive: false` throws a standard `Error`, allowing transient maintenance toggles to recover on retry).
- **Unrecoverable errors**: Missing `Event`, missing `WebhookEndpoint`, or AES-GCM secret decryption failure throw BullMQ's `UnrecoverableError`, immediately transitioning `Delivery` to `FAILED` without burning retry cycles.

### Delivery State Machine and Backoff Policy

```mermaid
stateDiagram-v2
    [*] --> PENDING : Event ingested & Delivery created

    state Delivery_Worker {
        PENDING --> SUCCESS : Receiver returns 2xx
        PENDING --> PENDING : Recoverable failure & attempt < 3
        PENDING --> FAILED : Retries exhausted or UnrecoverableError
    }

    FAILED --> PENDING : Operator triggers POST /dlq/:jobId/retry
```

BullMQ schedules retries using `initialDelay * 2^(attemptsMade - 1)`. Standard events use a 1,000 ms base delay (retrying after 1s, then 2s), while `demo.*` events use a 4,000 ms base delay (4s, then 8s) so intermediate states remain visible in the UI. Both queues retain up to 1,000 completed jobs and 5,000 failed jobs to bound Redis memory growth.

## 5. HTTP Request Pipeline and Traffic Protection

Every inbound HTTP request passes through an ordered middleware pipeline in `api/src/index.ts`:

```text
Request
  --> Pino HTTP Logger (method, URL, status code)
  --> CORS Origin Check (strict array membership against ALLOWED_ORIGINS)
  --> Route Branch:
        ├── /webhook-test --> ingestionLimiter --> express.raw (256kb) --> Receiver Router
        └── All other routes --> express.json (50kb) --> Tier Rate Limiter --> Zod Validator --> Controller
  --> Centralized Error Middleware (4xx passes message; 5xx logs stack & returns generic message)
```

### Pipeline Design Decisions

- **Raw body isolation**: Webhook signature verification requires exact wire bytes because JSON parsing and re-stringifying can alter whitespace or key order. Mounting `express.raw` exclusively on `/webhook-test` (with a 256kb ceiling) keeps cryptographic verification exact while enforcing a tighter 50kb JSON limit across control-plane routes.
- **Exact-match CORS validation**: `ALLOWED_ORIGINS` is parsed once at startup into a string array. Origin checks use strict `includes(origin)` membership rather than regular expressions or substring checks, avoiding domain-suffix spoofing while allowing server-to-server calls without an `Origin` header.
- **Distributed sliding-window rate limiting**: `api/src/middlewares/rate-limit.middleware.ts` avoids fixed-window boundary spikes by tracking client requests via trusted proxy IP (`req.ip` with `trust proxy: 1`) or direct socket address in a Redis sorted set. Each request generates a unique member `${now}:${uuid}` scored by `now` inside an atomic `MULTI` transaction (`ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`, `EXPIRE`) to prevent same-millisecond collisions and boundary bursts, emitting standard `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` headers. If an incoming request exceeds the quota (`requestCount > max`), the middleware returns HTTP 429 and prunes the speculative member asynchronously (`redis.zrem`) so rejected attempts do not consume future quota.
- **Fail-open availability**: If Redis is unreachable, the rate limiter logs the error and calls `next()`, choosing temporary loss of throttling over taking down the entire API.

| Tier                     | Window Limit  | Protected Operations                                         |
| :----------------------- | :------------ | :----------------------------------------------------------- |
| `ingestionLimiter`       | 600 req / min | `POST /webhook-test`                                         |
| `readLimiter`            | 300 req / min | Dashboard polling and inspection (`GET` endpoints)           |
| `writeLimiter`           | 60 req / min  | Endpoint CRUD, secret rotation, visitor counter              |
| `strictOperationLimiter` | 15 req / min  | `POST /events`, `POST /dlq/:jobId/retry`, `POST /demo/start` |

`GET /` and `GET /health` are unthrottled so orchestrator probes never fail due to rate limits.

## 6. Security, Trust Boundaries, and Receiver Protocol

Hookfire enforces security across three boundaries: storage, transport, and consumption.

### Secret Encryption at Rest (AES-256-GCM)

Storing plaintext signing secrets in PostgreSQL turns any SQL dump or read-replica leak into a key compromise. `api/src/utils/crypto.ts` encrypts secrets before persistence using AES-256-GCM with a 32-byte `ENCRYPTION_KEY` and a fresh random 12-byte IV per secret. The ciphertext, IV, and GCM authentication tag are stored as hex strings; plaintext secrets exist only briefly at creation/rotation (`rawSecret` returned once) and in memory during worker signing or test verification. API responses for endpoints (`GET /endpoints`, `POST /endpoints`, `PATCH /endpoints/:id`, `POST /endpoints/:id/rotate-secret`) and delivery details (`GET /deliveries/:id`) omit encrypted signing keys, IVs, and authentication tags from outgoing payloads.

### Request Signing, Replay Defense, and Secret Rotation

```mermaid
flowchart LR
    Payload["timestamp + '.' + rawBody"] --> HMAC["HMAC-SHA256 (active key)"]
    PrevKey["previous key (if rotatedAt < 24h)"] --> PrevHMAC["HMAC-SHA256 (previous key)"]
    HMAC --> Header["X-Hookfire-Signature: v1=...[,v0=...]"]
    PrevHMAC --> Header
    Header --> Receiver["Receiver checks: |now - ts| <= 300s -> timingSafeEqual -> ProcessedWebhook insert"]
```

- **Timestamp binding**: Signing `${timestamp}.${rawBody}` binds the dispatch timestamp to the payload body so neither can be modified independently.
- **Zero-downtime rotation**: `POST /endpoints/:id/rotate-secret` shifts the active encrypted secret fields into `previousSecret*` columns and sets `rotatedAt`. For 24 hours, outbound dispatches include both `v1` (new secret) and `v0` (previous secret), allowing receivers to swap keys without dropping webhooks.
- **Reference receiver verification (`/webhook-test`)**: Rejects timestamps outside a 300-second window (`401`), compares decoded hex signatures via `crypto.timingSafeEqual` to prevent timing side-channels, and acquires an idempotency lock in `ProcessedWebhook` (catching Prisma unique violation `P2002` to return `200` safely on duplicate deliveries).

## 7. Dashboard Architecture and Demo Engine

### Frontend Control Loop (`dashboard/src`)

The React 19 + Vite SPA (`dashboard/src/pages/Dashboard.tsx`) communicates with the API through a centralized Axios client (`dashboard/src/api/client.ts`). In local development, `VITE_API_URL` targets the Express API directly; on Vercel, `VITE_API_URL` is left unset so requests are relative and same-origin, rewritten by `dashboard/vercel.ts` to `API_ORIGIN`. State is organized into three tabs without client-side URL routing:

- **Deliveries tab**: Renders aggregate database metrics (`MetricCard`), live BullMQ `webhook-delivery` counts (`QueueObservability`), a server-paginated and status-filtered `DeliveryTable`, and a `DeliveryDetailModal` showing attempt timelines, errors, raw payload JSON, and a DLQ retry trigger for `FAILED` deliveries. Auto-refresh polls every 5 seconds normally and accelerates to 2 seconds while a demo run is active.
- **Endpoints tab**: Manages endpoint registration, URL/subscription editing, active status toggles, secret rotation with one-time secret reveal (`SecretDisplayModal`), and guarded deletion when delivery history is empty.
- **Test Dispatcher tab**: Allows manual publishing of custom or preset events directly to `POST /events`.

### Deterministic Demo Orchestrator (`routes/demo.routes.ts`)

To make queue backlogs, retries, and DLQ recovery immediately observable on a public instance, the demo system coordinates three pieces:

1. **Shared run lock and reset**: `POST /demo/start` enforces a single concurrent simulation (`75s` dispatch window + `15s` buffer), clears all database tables, obliterates both BullMQ queues, and seeds four demo endpoints (`${APP_URL}/webhook-test?endpoint=a..d`) plus one standard endpoint.
2. **Batched traffic**: `runOrchestrator` dispatches 150 `demo.*` events in 30 batches of 5 every 2.5 seconds while `useDemo.ts` tracks visitor identity (`hookfire:visitor_counter` in Redis, cached per browser in `localStorage` under `hookfire_visitor_id`) and synchronized countdown state.
3. **Deterministic failure injection**: Inside `deliverWebhookJob`, `demo.*` events introduce a 900ms delay (keeping jobs visible in the `active` queue state) and predictable failures—`demo.payment.succeeded` fails attempt 1, `demo.invoice.failed` fails attempts 1–2, and `demo.refund.processed` (subscribed by endpoints `a`, `b`, and `d`) exhausts all 3 attempts into the DLQ, then succeeds on endpoint `a` and stays failing on `b`/`d` when manually retried.

## 8. Codebase Organization

```text
hookfire/
├── .env.example
├── docker-compose.dev.yml     # Local dev stack (Postgres, Redis, API, workers, dashboard)
├── docker-compose.infra.yml   # Local Redis only for bare-metal development
├── docker-compose.redis.yml   # Standalone production Redis 8 with TLS and ACLs
├── docker-compose.prod.yml    # Production backend stack (Postgres, migrate, API, workers)
├── redis/
│   ├── gen-certs.sh           # Self-signed CA & server cert generator for Redis TLS
│   ├── redis.conf             # Redis 8 config (AOF, noeviction, dual plaintext/TLS ports)
│   └── users.acl.example      # ACL template for admin, Hookfire, and external apps
├── api/
│   ├── prisma/                # Prisma 7 schema and SQL migrations
│   └── src/
│       ├── config/            # Zod env validation (env.ts) and Redis connection options
│       ├── controllers/       # Thin HTTP handlers mapping requests to services
│       ├── lib/               # Singletons: PrismaClient, Pino logger, shared IORedis client
│       ├── middlewares/       # Logging, CORS, Redis sliding-window rate limiter, error handler
│       ├── processors/        # Job handlers (fanout.processor.ts, webhook.processor.ts)
│       ├── queues/            # BullMQ queue definitions (fanout-webhook, webhook-delivery)
│       ├── routes/            # Express routers for all 8 API domains
│       ├── services/          # Business logic (event, delivery, endpoint, webhook, queue, idempotency)
│       ├── utils/             # AES-256-GCM crypto and HMAC-SHA256 signature helpers
│       ├── validators/        # Zod schemas for events and endpoints
│       ├── workers/           # BullMQ Worker registration and event hooks
│       ├── index.ts           # Express server entry point
│       ├── fanout-worker.entry.ts
│       └── webhook-worker.entry.ts
└── dashboard/
    ├── vercel.ts              # Vercel same-origin API rewrites and SPA fallback
    └── src/
        ├── api/               # Axios client (client.ts)
        ├── components/        # Tabs, tables, metric cards, queue panel, modals, demo banner
        ├── hooks/             # useDemo.ts (visitor tracking & countdown polling)
        ├── pages/             # Dashboard.tsx
        └── types/             # TypeScript API response contracts
```

## 9. API Contract

| Method   | Path                           | Rate Limiter             | Purpose                                                                                                    |
| :------- | :----------------------------- | :----------------------- | :--------------------------------------------------------------------------------------------------------- |
| `GET`    | `/`                            | None                     | Basic liveness banner                                                                                      |
| `GET`    | `/health`                      | None                     | Verifies PostgreSQL (`SELECT 1`) and Redis (`PING`) (`200` / `503`)                                        |
| `POST`   | `/events`                      | `strictOperationLimiter` | Validate `{ eventType, payload }`, persist `Event`, queue fan-out (`201`)                                  |
| `GET`    | `/events`                      | `readLimiter`            | List all events                                                                                            |
| `GET`    | `/events/:id`                  | `readLimiter`            | Fetch single event (`404` if missing)                                                                      |
| `GET`    | `/events/:id/deliveries`       | `readLimiter`            | Fetch deliveries associated with an event                                                                  |
| `GET`    | `/deliveries`                  | `readLimiter`            | Paginated deliveries (`page`, `limit` up to 100, optional `status` filter)                                 |
| `GET`    | `/deliveries/:id`              | `readLimiter`            | Fetch delivery with `event`, sanitized `endpoint`, and ordered `attempts`                                  |
| `GET`    | `/metrics`                     | `readLimiter`            | Aggregate totals and `successRate` percentage                                                              |
| `GET`    | `/metrics/queues`              | `readLimiter`            | Live BullMQ `webhook-delivery` counts (`waiting`, `active`, `completed`, `failed`, `delayed`)              |
| `GET`    | `/dlq`                         | `readLimiter`            | List up to 100 failed jobs in `webhook-delivery`                                                           |
| `POST`   | `/dlq/:jobId/retry`            | `strictOperationLimiter` | Replay a failed BullMQ job (`jobId` equals `deliveryId`); sets `Delivery.status = "PENDING"`               |
| `GET`    | `/endpoints`                   | `readLimiter`            | List sanitized endpoints with subscriptions and delivery counts                                            |
| `POST`   | `/endpoints`                   | `writeLimiter`           | Register endpoint (`url`, optional `secret` >= 8 chars, `subscriptions` >= 1); returns `rawSecret` once    |
| `PATCH`  | `/endpoints/:id`               | `writeLimiter`           | Update `url`, `isActive`, or replace `subscriptions` transactionally (sanitized)                           |
| `DELETE` | `/endpoints/:id`               | `writeLimiter`           | Delete endpoint (`400` if delivery history exists)                                                         |
| `POST`   | `/endpoints/:id/rotate-secret` | `writeLimiter`           | Rotate signing secret (optional `secret` >= 8 chars), start 24h overlap, return sanitized with `rawSecret` |
| `POST`   | `/demo/start`                  | `strictOperationLimiter` | Reset state, seed demo endpoints, launch 90s demo run                                                      |
| `GET`    | `/demo/status`                 | `readLimiter`            | Return current demo lock status and timestamps                                                             |
| `POST`   | `/demo/visitor`                | `writeLimiter`           | Increment Redis visitor counter and return `Visitor #<n>`                                                  |
| `POST`   | `/webhook-test`                | `ingestionLimiter`       | Built-in HMAC-verified, idempotent receiver endpoint                                                       |

### Contract Examples

`POST /events` request and `201 Created` response:

```json
// Request
{
  "eventType": "payment.succeeded",
  "payload": { "id": "evt_943892", "amount": 2500, "currency": "usd" }
}

// Response (201)
{
  "success": true,
  "message": "Event created successfully",
  "data": {
    "id": "cldf88239000108l23knb23p1",
    "eventType": "payment.succeeded",
    "payload": { "id": "evt_943892", "amount": 2500, "currency": "usd" },
    "createdAt": "2026-07-02T14:00:00.000Z"
  }
}
```

`POST /endpoints` request and `201 Created` response (one-time `rawSecret` returned; encrypted columns omitted):

```json
// Request
{
  "url": "https://api.merchant.com/webhooks/incoming",
  "secret": "my-secure-webhook-passphrase",
  "subscriptions": ["payment.succeeded", "payment.failed"]
}

// Response (201)
{
  "success": true,
  "message": "Webhook endpoint created successfully",
  "data": {
    "id": "cldf88547000208l24knb54p2",
    "url": "https://api.merchant.com/webhooks/incoming",
    "isActive": true,
    "createdAt": "2026-07-02T14:00:00.000Z",
    "rawSecret": "my-secure-webhook-passphrase",
    "subscriptions": [
      { "eventType": "payment.succeeded" },
      { "eventType": "payment.failed" }
    ]
  }
}
```

`GET /deliveries/:id` `200 OK` response (includes event, sanitized endpoint, and ordered attempts):

```json
// Response (200)
{
  "success": true,
  "message": "Delivery retrieved successfully",
  "data": {
    "id": "cldf88701000308l25knb70p3",
    "eventId": "cldf88239000108l23knb23p1",
    "endpointId": "cldf88547000208l24knb54p2",
    "status": "SUCCESS",
    "attemptCount": 1,
    "latestError": null,
    "lastAttemptAt": "2026-07-02T14:00:01.200Z",
    "createdAt": "2026-07-02T14:00:00.100Z",
    "updatedAt": "2026-07-02T14:00:01.205Z",
    "event": {
      "id": "cldf88239000108l23knb23p1",
      "eventType": "payment.succeeded",
      "payload": { "id": "evt_943892", "amount": 2500, "currency": "usd" },
      "createdAt": "2026-07-02T14:00:00.000Z"
    },
    "endpoint": {
      "id": "cldf88547000208l24knb54p2",
      "url": "https://api.merchant.com/webhooks/incoming",
      "isActive": true,
      "rotatedAt": null,
      "createdAt": "2026-07-02T14:00:00.000Z"
    },
    "attempts": [
      {
        "id": "cldf88720000408l26knb72p4",
        "deliveryId": "cldf88701000308l25knb70p3",
        "status": "SUCCESS",
        "attemptNumber": 1,
        "errorMessage": null,
        "startedAt": "2026-07-02T14:00:00.200Z",
        "finishedAt": "2026-07-02T14:00:01.200Z"
      }
    ]
  }
}
```

## 10. Configuration and Container Topology

Hookfire validates configuration at startup using Zod (`api/src/config/env.ts`) and exits immediately if required variables are missing or malformed:

| Variable             | Scope         | Required | Default       | Role                                                                                                |
| :------------------- | :------------ | :------- | :------------ | :-------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`       | API / Workers | Yes      | —             | PostgreSQL connection string for Prisma and `pg`                                                    |
| `REDIS_HOST`         | API / Workers | Yes      | —             | Redis hostname (`localhost` bare-metal, `redis` in Compose)                                         |
| `REDIS_PORT`         | API / Workers | No       | `6379`        | Redis TCP port                                                                                      |
| `REDIS_USERNAME`     | API / Workers | No       | —             | Optional Redis ACL username (uses `default` when omitted)                                           |
| `REDIS_PASSWORD`     | API / Workers | No       | `""`          | Redis authentication password                                                                       |
| `REDIS_TLS`          | API / Workers | No       | `false`       | Enables TLS (`rediss://`) connections when set to `true`                                            |
| `REDIS_CA_CERT_PATH` | API / Workers | No       | —             | Optional CA certificate file path for self-signed Redis TLS verification                            |
| `ENCRYPTION_KEY`     | API / Workers | Yes      | —             | Exact 32-character master key for AES-256-GCM                                                       |
| `WEBHOOK_SECRET`     | API           | Yes      | —             | Fallback HMAC secret for `/webhook-test`                                                            |
| `ALLOWED_ORIGINS`    | API           | Yes      | —             | Comma-separated CORS origin whitelist                                                               |
| `APP_URL`            | API           | Yes      | —             | Base URL used for seeded demo receiver endpoints                                                    |
| `PORT`               | API           | No       | `3000`        | Express server port                                                                                 |
| `NODE_ENV`           | API / Workers | No       | `development` | `development`, `production`, or `test`                                                              |
| `LOG_LEVEL`          | API / Workers | No       | `info`        | Minimum Pino log level (`api/src/lib/logger.ts`, read outside Zod schema)                           |
| `VITE_API_URL`       | Dashboard     | Dev only | —             | API base URL compiled into the Vite bundle; omitted on Vercel when `vercel.ts` rewrites same-origin |

Four Compose files organize runtime environments across local and EC2 deployments (see [README.md](README.md) for dev commands and [DEPLOYMENT.md](DEPLOYMENT.md) for production setup):

- `docker-compose.dev.yml`: Local development stack running `tsx watch` and the Vite dev server.
- `docker-compose.infra.yml`: Local Redis container for bare-metal development.
- `docker-compose.redis.yml`: Standalone Redis 8 with AOF persistence, ACLs, and TLS mapped from container port 6380 to host port 6379.
- `docker-compose.prod.yml`: Production PostgreSQL, Express API exposed on EC2 port 80, shared non-root `runtime` workers on `shared-infra`, and a dedicated `migrator` target for `prisma migrate deploy`.

## 11. Architectural Trade-offs and Evolution

### Intentional Trade-offs

| Design Choice                                        | Engineering Rationale                                                                                 | Known Trade-off                                                                                              |
| :--------------------------------------------------- | :---------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------- |
| Two-stage queue (`fanout` -> `delivery`)             | Isolates ingestion latency and prevents one failing receiver from blocking others                     | Adds an extra Redis hop and transient queue memory overhead                                                  |
| BullMQ failed set as DLQ                             | Reuses `job.retry()` and `getFailed()` without maintaining a second DLQ table                         | Failed jobs live in Redis memory and are capped at `5,000` entries                                           |
| Non-transactional DB + Redis ingestion               | Keeps `POST /events` fast without holding database locks across network calls                         | If Redis fails immediately after PostgreSQL commits `Event`, the event persists without a queued fan-out job |
| AES-256-GCM at rest                                  | Protects stored signing secrets against raw database leaks                                            | Requires per-delivery decryption and careful lifecycle of `ENCRYPTION_KEY`                                   |
| 24-hour dual-signature rotation                      | Lets receivers roll keys cleanly with zero downtime                                                   | Receivers must parse comma-delimited `v1`/`v0` signatures                                                    |
| Fail-open Redis rate limiter                         | Keeps API traffic flowing during transient Redis outages                                              | Rate limits are temporarily unenforced while Redis is unreachable                                            |
| Standalone shared Redis (`docker-compose.redis.yml`) | Decouples Redis lifecycle so multiple projects share one server with ACLs, `noeviction`, AOF, and TLS | All tenants share one RAM pool and single-threaded CPU loop                                                  |

### Planned Scalability Adaptations

1. **Transactional Outbox Pattern**: Write an outbox record inside the `Event` transaction and relay it to `fanoutQueue` asynchronously, closing the dual-write gap between PostgreSQL and Redis.
2. **Per-Endpoint Concurrency Isolation**: Route noisy or slow endpoints into dedicated BullMQ rate-limit groups or tiered queues so a single degraded target cannot saturate shared worker concurrency.
3. **Graceful Worker Shutdown**: Handle `SIGTERM` and `SIGINT` in worker entry points with `worker.close()`, allowing active HTTP dispatches to finish before container shutdown.
4. **Circuit Breaker Auto-Deactivation**: Automatically toggle `isActive: false` after sustained consecutive delivery failures to stop spending retry capacity on permanently dead endpoints.
5. **Expanded Querying and Virtualized UI**: Add server-side search and date filtering on deliveries alongside windowed table rendering for high-volume histories.

## 12. Technology Stack

| Layer             | Technology                                     | Version (from manifests)                                |
| :---------------- | :--------------------------------------------- | :------------------------------------------------------ |
| Backend Runtime   | Node.js, TypeScript, tsx                       | Node 24 LTS Alpine, TypeScript `^6.0.3`, tsx `^4.22.4`  |
| HTTP Framework    | Express                                        | `^5.2.1`                                                |
| Database & ORM    | PostgreSQL, Prisma, `@prisma/adapter-pg`, `pg` | PostgreSQL `16-alpine`, Prisma `^7.8.0`, `pg` `^8.21.0` |
| Queues & Cache    | BullMQ, IORedis, Redis                         | BullMQ `^5.79.1`, IORedis `^5.4.1`, Redis `8-alpine`    |
| Validation & HTTP | Zod, Axios                                     | Zod `^4.4.3`, Axios `^1.18.1`                           |
| Logging           | Pino, pino-http                                | Pino `^10.3.1`, pino-http `^11.0.0`                     |
| Frontend          | React, Vite, TypeScript, Axios                 | React `^19.2.7`, Vite `^8.1.0`, TypeScript `~6.0.2`     |
| Frontend Hosting  | Vercel (`dashboard/vercel.ts`)                 | Same-origin `API_ORIGIN` rewrites and SPA fallback      |
