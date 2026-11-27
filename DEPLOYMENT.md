# Hookfire Deployment Guide

This guide covers deploying and operating Hookfire in production on an Ubuntu Linux host (such as an AWS EC2 instance) using Docker Compose and Nginx.

## 1. Infrastructure and Security Group

For an AWS EC2 deployment (for example, Ubuntu on a `t3.micro` instance):

1. Provision an Ubuntu EC2 instance with an SSH key pair and billing alerts enabled.
2. Configure inbound Security Group rules:

| Port  | Protocol | Source        | Purpose                                |
| :---- | :------- | :------------ | :------------------------------------- |
| `22`  | TCP      | Admin IP only | SSH access                             |
| `80`  | TCP      | `0.0.0.0/0`   | Public HTTP traffic to Nginx           |
| `443` | TCP      | `0.0.0.0/0`   | Optional, required when enabling HTTPS |

Leave `5432` (PostgreSQL), `6379` (Redis), and `3000` (Express API) closed to the public internet. In `docker-compose.prod.yml`, only the `dashboard` container binds port `80` to the host.

Outbound Security Group rules should allow all traffic so `webhook-worker` can dispatch HTTP `POST` requests to external receiver URLs and Docker can pull base images.

## 2. Host Preparation

Connect via SSH, update packages, and install Git, Docker Engine, and the Docker Compose plugin:

```bash
sudo apt update && sudo apt upgrade -y
sudo reboot
```

After installing Docker and Compose, add the `ubuntu` user to the `docker` group and reconnect:

```bash
sudo usermod -aG docker ubuntu
```

Clone the repository:

```bash
git clone <repository-url>
cd hookfire
```

## 3. Environment Configuration

Create a root `.env` file in the repository root (never commit `.env` to version control). `docker-compose.prod.yml` reads these variables:

### Infrastructure

- `POSTGRES_USER`: PostgreSQL username
- `POSTGRES_PASSWORD`: PostgreSQL password
- `POSTGRES_DB`: Database name (defaults to `hookfire`)
- `REDIS_PASSWORD`: Redis authentication password

### Backend Services (`api`, `fanout-worker`, `webhook-worker`)

- `ENCRYPTION_KEY`: Exactly 32 characters for AES-256-GCM secret encryption
- `WEBHOOK_SECRET`: Fallback HMAC signing secret for `/webhook-test`
- `APP_URL`: Base URL for internal demo receiver endpoints (set to `http://api:3000` inside Docker Compose)
- `ALLOWED_ORIGINS`: Comma-separated allowed CORS origins (include the production origin, such as `http://<ec2-public-ip>` or `https://your-domain.com`, because browsers send an `Origin` header on same-origin `POST`/`PATCH`/`DELETE` requests)

`docker-compose.prod.yml` automatically constructs `DATABASE_URL` from `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`, sets `REDIS_HOST=redis`, `REDIS_PORT=6379`, `PORT=3000`, and `NODE_ENV=production`.

### Frontend (`dashboard`)

`dashboard/Dockerfile.prod` compiles the Vite React bundle into static assets during `docker compose build`. Because `dashboard/src/api/client.ts` sets `baseURL: import.meta.env.VITE_API_URL`, leaving `VITE_API_URL` unset at build time causes the dashboard to issue relative requests (such as `/metrics` and `/deliveries`) to Nginx on port `80`, which proxies them to the `api` container.

## 4. Production Topology and Networking

`docker-compose.prod.yml` runs six containers on an isolated Docker bridge network:

```text
Internet
   │
   ▼
dashboard (Nginx on host port 80)
   ├── Static React SPA (try_files $uri $uri/ /index.html)
   └── Proxied API paths -> http://api:3000 (HTTP/1.1 keep-alive)
                              │
                    ┌─────────┴─────────┐
                    ▼                   ▼
                postgres              redis
           (postgres:16-alpine)   (redis:8-alpine)
                                        │
                            ┌───────────┴───────────┐
                            ▼                       ▼
                      fanout-worker           webhook-worker
```

### Nginx Reverse Proxy (`dashboard/nginx.conf`)

- Serves the built React application from `/usr/share/nginx/html` with SPA history fallback.
- Proxies `^/(events|deliveries|metrics|dlq|endpoints|demo|webhook-test)` to `http://api:3000` with `proxy_http_version 1.1` (enabling persistent upstream connections) and forwarding headers (`Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto`).

### Container Images

- `api/Dockerfile.prod`: Multi-stage `node:20-alpine` build that installs dependencies, generates the Prisma client, compiles TypeScript (`npm run build`), prunes dev dependencies, and runs `node dist/index.js`.
- `fanout-worker` and `webhook-worker`: Reuse the `hookfire-api-prodimage` image with command overrides (`npm run start:fanout-worker` and `npm run start:webhook-worker`).
- `dashboard/Dockerfile.prod`: Multi-stage build compiling Vite assets with `node:20-alpine` and serving them via `nginx:1.29-alpine`.

## 5. Database and Redis Behavior

- **PostgreSQL**: Uses the named Docker volume `postgres_data_prod` mounted at `/var/lib/postgresql/data`. Apply schema migrations with `prisma migrate deploy` rather than `prisma db push` in production.
- **Redis**: Configured with `--save "" --appendonly no` so queue state stays in memory without disk persistence, keeping container footprint small for single-node deployments.

## 6. Deployment and Upgrade Flow

1. Pull the latest code and stop existing containers if upgrading:

   ```bash
   git pull
   docker compose -f docker-compose.prod.yml down
   ```

2. Build production images:

   ```bash
   docker compose -f docker-compose.prod.yml build --no-cache
   ```

3. Start PostgreSQL and Redis first so migrations can run against healthy infrastructure:

   ```bash
   docker compose -f docker-compose.prod.yml up -d postgres redis
   ```

4. Apply pending Prisma migrations:

   ```bash
   docker compose -f docker-compose.prod.yml run --rm api npx prisma migrate deploy
   ```

5. Start the remaining application and worker services:

   ```bash
   docker compose -f docker-compose.prod.yml up -d
   ```

## 7. Verification and Operations

### Status and Resource Checks

```bash
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f
docker stats
```

### Health Checks

`docker-compose.prod.yml` defines health checks for:

- `postgres`: `pg_isready` every 10s
- `redis`: `redis-cli ping` every 10s
- `api`: `wget --spider http://localhost:3000/health` every 15s (verifies Express, PostgreSQL, and Redis)
- `dashboard`: `wget --spider http://127.0.0.1` every 15s

Note that `/health` is used inside the Docker network and is not matched by the `nginx.conf` API proxy regex. You can verify API health directly from the host via Docker:

```bash
docker compose -f docker-compose.prod.yml exec api wget -qO- http://localhost:3000/health
```

### Logging

The API and workers write structured JSON logs via Pino to `stdout` and `stderr`. Every service in `docker-compose.prod.yml` uses Docker's `json-file` log driver with `max-size: "10m"` and `max-file: "2"` to bound disk usage.

## 8. Future Production Hardening

- Terminate TLS/HTTPS on port `443` with a custom domain and Let's Encrypt certificates.
- Add automated `pg_dump` backups for `postgres_data_prod` to off-host storage.
- Enable Redis persistence (`appendonly yes`) if in-flight queue jobs must survive broker restarts.
- Add CI/CD workflows and external alerting/metrics collection (Prometheus, Grafana, or CloudWatch).
