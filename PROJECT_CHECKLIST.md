# Hookfire Project Checklist

Verification checklist of implemented capabilities and engineering concepts in the Hookfire codebase.

## Core Architecture

- [x] Event-driven webhook delivery engine decoupling ingestion from delivery
- [x] Two-stage queue architecture (`fanout-webhook` -> `webhook-delivery`)
- [x] Separate Express API, fan-out worker, webhook delivery worker, and React dashboard processes

## Express API and Validation

- [x] Resource-based REST routers (`events`, `deliveries`, `endpoints`, `metrics`, `dlq`, `demo`, `health`, `webhook-test`)
- [x] Thin controllers delegating business logic to services
- [x] Centralized error middleware (`error.middleware.ts`)
- [x] Startup environment validation with Zod (`config/env.ts`)
- [x] Request payload validation with Zod (`CreateEventSchema`, `CreateWebhookEndpointSchema`, `UpdateWebhookEndpointSchema`, `RotateSecretSchema`)
- [x] Body size limits (`50kb` JSON globally, `256kb` raw JSON buffer on `/webhook-test`)
- [x] Strict `ALLOWED_ORIGINS` array membership CORS validation
- [x] Single-hop proxy trust configuration (`app.set("trust proxy", 1)`) for reliable client IP resolution

## Database and Persistence (PostgreSQL + Prisma 7)

- [x] PostgreSQL persistence using Prisma 7 and `@prisma/adapter-pg`
- [x] Relational schema (`Event`, `Delivery`, `DeliveryAttempt`, `WebhookEndpoint`, `EndpointSubscription`, `ProcessedWebhook`)
- [x] Cascade deletes on `DeliveryAttempt` and `EndpointSubscription`
- [x] Database indexes (`Event(eventType, createdAt)`, `Delivery(status)`, `Delivery(eventId, endpointId)`, `DeliveryAttempt(deliveryId)`)
- [x] Unique constraints (`WebhookEndpoint.url`, `EndpointSubscription(endpointId, eventType)`, `ProcessedWebhook.deliveryId`)
- [x] Paginated delivery queries with status filtering
- [x] Array-batched Prisma transactions (`prisma.$transaction([ ... ])`) for synchronized `Delivery` + `DeliveryAttempt` state updates and endpoint creation/updates
- [x] Versioned SQL migrations deployed via `prisma migrate deploy`

## Queues, Workers, and Delivery Reliability

- [x] Redis-backed BullMQ queues (`fanout-webhook`, `webhook-delivery`)
- [x] Job ID deduplication (`eventId` for fan-out, `deliveryId` for delivery)
- [x] Job retention caps (1,000 completed, 5,000 failed)
- [x] Parallel per-endpoint fan-out isolation (`Promise.allSettled`) with internal enqueue retries (`retryWithBackoff`)
- [x] Concurrent webhook delivery worker (`concurrency: 10`) with 10-second HTTP dispatch timeout
- [x] Exponential backoff retries (3 attempts; 1,000 ms base in standard mode, 4,000 ms base in demo mode)
- [x] Permanent failure classification via `UnrecoverableError` and exhausted retry handling
- [x] Dead-letter queue inspection (`GET /dlq`) and manual job retry (`POST /dlq/:jobId/retry`) with synchronized `Delivery.status = "PENDING"` database transitions
- [x] Delivery-level idempotency in `/webhook-test` via `ProcessedWebhook` unique constraint (`P2002` handling)

## Security and Cryptography

- [x] AES-256-GCM encryption at rest for endpoint signing secrets (12-byte random IV + auth tag)
- [x] Safe API response projections omitting encrypted signing secrets, IVs, and auth tags from endpoint and delivery payloads
- [x] HMAC-SHA256 payload signing (`timestamp.rawBody`)
- [x] Outbound delivery headers (`X-Hookfire-Signature`, `X-Hookfire-Timestamp`, `X-Hookfire-Delivery-Id`)
- [x] Replay attack protection enforcing a 300-second timestamp window in `/webhook-test`
- [x] Constant-time signature verification with `crypto.timingSafeEqual`
- [x] Secret rotation (`POST /endpoints/:id/rotate-secret`) with a 24-hour `v1` / `v0` dual-signature grace period

## Dashboard and Demo System

- [x] React + Vite dashboard with Deliveries, Endpoints, and Test Dispatcher tabs
- [x] Delivery metrics cards and BullMQ queue observability counts
- [x] Paginated delivery table with status filter, auto-refresh (2s in demo, 5s idle), and detail modal
- [x] Endpoint management (create, edit URL/subscriptions, toggle active status, rotate secret, delete when unused)
- [x] One-time raw secret display modal on endpoint creation and rotation
- [x] Built-in demo runner (`POST /demo/start`, `GET /demo/status`, `POST /demo/visitor`) with state reset, countdown banner, and deterministic failure injection

## Observability and Rate Limiting

- [x] Health check endpoint (`GET /health`) verifying PostgreSQL and Redis
- [x] Structured logging with Pino and `pino-http`
- [x] Distributed sliding-window rate limiter in Redis with collision-free members (`${now}:${uuid}`), exact quota evaluation, non-blocking cleanup, and fail-open availability

## Containerization and Deployment

- [x] Separate development (`docker-compose.dev.yml`), infrastructure (`docker-compose.infra.yml`), standalone Redis (`docker-compose.redis.yml`), and production (`docker-compose.prod.yml`) Compose configs
- [x] Multi-stage production Dockerfile for `api` with non-root `USER node` (`runtime` shared with workers, plus dedicated `migrator` target for `prisma migrate deploy`)
- [x] Vercel SPA deployment config (`dashboard/vercel.ts`) with same-origin `API_ORIGIN` rewrites
- [x] Internal-only PostgreSQL networking in production
- [x] Standalone shared Redis with `noeviction` memory policy, AOF persistence (`appendfsync everysec`), Redis ACL template (`redis/users.acl.example`), and free self-signed TLS (`redis/gen-certs.sh`, `REDIS_TLS`, `REDIS_CA_CERT_PATH`)
- [x] Container health checks, restart policies, and Docker `json-file` log rotation

## Concepts Demonstrated

- [x] Event-driven architecture and two-stage fan-out
- [x] Asynchronous job queues, worker isolation, and Dead Letter Queues
- [x] At-least-once delivery semantics, exponential backoff, and receiver idempotency
- [x] Webhook authentication with HMAC-SHA256, replay protection, timing-safe comparison, and zero-downtime secret rotation
- [x] Secret encryption at rest using AES-256-GCM
- [x] Sliding-window distributed rate limiting in Redis
- [x] Multi-container Docker Compose orchestration, Redis TLS/ACL multi-tenancy, and Vercel edge routing
