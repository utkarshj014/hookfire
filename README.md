# Hookfire

Hookfire is a decoupled, event-driven webhook delivery engine designed for low-latency event ingestion and reliable asynchronous background delivery.

Live Demo: [https://hookfire.vercel.app](https://hookfire.vercel.app)

## Overview

Handling webhook dispatches inline inside HTTP request handlers slows down client responses and ties system availability to third-party receivers. Hookfire separates ingestion from delivery:

1. Incoming events are validated, persisted to PostgreSQL, and queued in Redis.
2. A fan-out worker resolves active endpoint subscriptions and creates isolated delivery records.
3. A delivery worker dispatches signed HTTP requests in parallel with automatic retries and dead-letter queue recovery.

## Key Capabilities

- **Two-Stage Fan-Out**: Decouples API ingestion from subscription resolution and per-endpoint delivery execution.
- **Retry and Dead-Letter Queue**: At-least-once delivery with exponential backoff, per-attempt tracking, and manual DLQ retries from the dashboard or API.
- **Cryptographic Security**: AES-256-GCM encryption at rest for signing secrets (with encrypted material excluded from API responses), HMAC-SHA256 timestamped signatures, replay window validation, and a 24-hour dual-signature secret rotation grace period.
- **Idempotency**: Database-backed delivery deduplication on the built-in test receiver using `X-Hookfire-Delivery-Id`.
- **Rate Limiting**: Four-tier Redis sliding-window rate limiters with trusted proxy IP resolution (`trust proxy: 1`) and fail-open fallback.
- **Interactive Dashboard and Demo Mode**: React dashboard for live metrics, queue observability, delivery inspection, endpoint management, and a built-in demo runner.
- **Lean Production Split**: React SPA deployed on Vercel with same-origin API routing, paired with Dockerized API, workers, PostgreSQL, and a standalone TLS-enabled shared Redis server on EC2.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): System design, data model, queue mechanics, security protocols, API reference, and architectural trade-offs.
- [DEPLOYMENT.md](DEPLOYMENT.md): Production deployment guide for Vercel (dashboard), AWS EC2 (API, workers, PostgreSQL), and standalone TLS Redis.
- [PROJECT_CHECKLIST.md](PROJECT_CHECKLIST.md): Verification checklist of implemented features and backend concepts.
- [dashboard/README.md](dashboard/README.md): Frontend single-page application setup, scripts, and environment routing.

## Quick Start (Development)

### Prerequisites

- Docker and Docker Compose (recommended for unified stack)
- Node.js 24 LTS+, PostgreSQL 16, and Redis 8 (only needed for bare-metal execution)

### Option 1: Docker Compose (Recommended)

1. Copy the root environment template:

   ```bash
   cp .env.example .env
   ```

2. Build and start all services (`postgres`, `redis`, `api`, `fanout-worker`, `webhook-worker`, `dashboard`):

   ```bash
   docker compose -f docker-compose.dev.yml up -d --build
   ```

3. Run Prisma database migrations to initialize PostgreSQL:

   ```bash
   docker compose -f docker-compose.dev.yml exec api npx prisma migrate dev
   ```

4. View logs or stop the stack when finished:

   ```bash
   docker compose -f docker-compose.dev.yml logs -f
   docker compose -f docker-compose.dev.yml down -v
   ```

Once running, the React dashboard is available at `http://localhost:5173` and the Express API at `http://localhost:3000`.

### Option 2: Bare-Metal Multi-Process

1. Start Redis using the infrastructure Compose file (ensure PostgreSQL 16 is also running locally):

   ```bash
   docker compose -f docker-compose.infra.yml up -d
   ```

2. Configure service environment files:

   ```bash
   cp api/.env.example api/.env
   cp dashboard/.env.example dashboard/.env
   ```

   Update `DATABASE_URL` and `REDIS_HOST` in `api/.env` to match your local PostgreSQL and Redis instances.

3. Install backend dependencies, apply migrations, and generate the Prisma client:

   ```bash
   cd api
   npm install
   npx prisma migrate dev
   npx prisma generate
   ```

4. Start each process in a separate terminal:

   ```bash
   # Terminal 1: Express API server
   cd api && npm run dev

   # Terminal 2: Fan-out worker
   cd api && npm run fanout-worker

   # Terminal 3: Webhook delivery worker
   cd api && npm run webhook-worker

   # Terminal 4: React dashboard (Vite)
   cd dashboard && npm install && npm run dev
   ```

## Service Ports

| Service         | Development Port | Production Port  | Access Scope                                                      |
| :-------------- | :--------------- | :--------------- | :---------------------------------------------------------------- |
| React Dashboard | 5173             | Vercel (HTTPS)   | Hosted on Vercel; proxies API routes via `dashboard/vercel.ts`    |
| Express API     | 3000             | 80 (EC2 -> 3000) | Publicly reachable on EC2 port 80                                 |
| Fan-Out Worker  | None             | None             | Background worker (`default` + `shared-infra` networks)           |
| Webhook Worker  | None             | None             | Background worker (`default` + `shared-infra` networks)           |
| PostgreSQL      | 5432             | Internal (5432)  | Internal Hookfire Docker network only                             |
| Redis           | 6379             | 6379 -> 6380 TLS | Plain 6379 on `shared-infra`; TLS 6380 published on EC2 host 6379 |

## Dashboard Showcase

The React dashboard provides live delivery metrics, BullMQ queue counts, per-attempt error logs, endpoint registration and secret rotation, and a test event dispatcher.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="Images/Image-1.png" alt="Metrics and Queue Observability" />
      <br />
      <sub><b>Figure 1:</b> Delivery metrics and live BullMQ queue counters.</sub>
    </td>
    <td width="50%" align="center">
      <img src="Images/Image-2.png" alt="Webhook Deliveries Log" />
      <br />
      <sub><b>Figure 2:</b> Paginated delivery log with status filtering and attempt counts.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="Images/Image-3.png" alt="Failed Delivery Details" />
      <br />
      <sub><b>Figure 3:</b> Failed delivery detail modal with attempt history and DLQ retry action.</sub>
    </td>
    <td width="50%" align="center">
      <img src="Images/Image-4.png" alt="Successful Delivery Details" />
      <br />
      <sub><b>Figure 4:</b> Successful delivery detail modal with payload inspection.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="Images/Image-5.png" alt="Endpoint Registry" />
      <br />
      <sub><b>Figure 5:</b> Endpoint registry for subscriptions, active toggles, and secret rotation.</sub>
    </td>
    <td width="50%" align="center">
      <img src="Images/Image-6.png" alt="Test Event Dispatcher" />
      <br />
      <sub><b>Figure 6:</b> Test event dispatcher for manual webhook publishing.</sub>
    </td>
  </tr>
</table>
