# Hookfire Deployment Guide

This guide covers deploying Hookfire in production using Vercel for the React dashboard and an Ubuntu AWS EC2 host running two Docker Compose stacks: a standalone TLS-enabled Redis service (`docker-compose.redis.yml`) and the Hookfire backend (`docker-compose.prod.yml`).

## 1. Production Architecture

```text
Browser
   │
   ▼ HTTPS
Vercel (React SPA + dashboard/vercel.ts rewrites)
   │
   ▼ HTTP (API_ORIGIN)
AWS EC2 Host
   ├── api (Host Port 80 -> Container Port 3000)
   │      ├── postgres (Internal Hookfire network)
   │      └── shared-infra network (redis:6379 plaintext inside host)
   ├── fanout-worker (Internal + shared-infra)
   ├── webhook-worker (Internal + shared-infra)
   └── hookfire-shared-redis (docker-compose.redis.yml)
          ├── Internal shared-infra: port 6379
          └── Host Port 6379 -> Container TLS Port 6380 (rediss:// for external apps)
```

## 2. AWS EC2 and Security Group Setup

1. Launch an Ubuntu EC2 instance (such as `t3.micro`) with an SSH key pair.
2. Configure inbound Security Group rules:

| Port   | Protocol | Source                  | Purpose                                                                |
| :----- | :------- | :---------------------- | :--------------------------------------------------------------------- |
| `22`   | TCP      | Admin IP only           | SSH administration                                                     |
| `80`   | TCP      | `0.0.0.0/0`             | Express API traffic (proxied from Vercel and external webhook senders) |
| `6379` | TCP      | Trusted source IPs only | External TLS Redis (`rediss://`) connections                           |

Never expose port 6379 to `0.0.0.0/0`. Restrict Security Group rules to specific trusted source IPs. Leave port 5432 (PostgreSQL) closed, as PostgreSQL stays isolated on Hookfire's internal Docker network. Outbound rules should allow all traffic so `webhook-worker` can send HTTP POST requests to target webhook URLs.

## 3. Host Preparation

Update packages and install Git and OpenSSL. If Docker and the Compose plugin are not already installed on the host, install Docker Engine and `docker-compose-v2`. Skip `docker-compose-v2` if `docker compose version` already succeeds via `docker-compose-plugin`, because both packages write `/usr/libexec/docker/cli-plugins/docker-compose`:

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git openssl
docker compose version || sudo apt install -y docker.io docker-compose-v2
sudo usermod -aG docker ubuntu
```

Log out and reconnect via SSH so Docker group membership applies.

On a 1 GB `t3.micro` host, add a 2 GB swap file so PostgreSQL, Redis, and Node builds have memory headroom:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

Clone the repository:

```bash
git clone <repository-url>
cd hookfire
```

## 4. Configure Standalone Redis with Free TLS

1. Generate the free self-signed CA and Redis server certificate using `sudo`, passing your EC2 public IP or domain so it is added to the certificate SANs. Running as root sets `redis.key` ownership to UID `999` with `600` permissions automatically:

   ```bash
   chmod +x redis/gen-certs.sh
   sudo ./redis/gen-certs.sh <EC2_PUBLIC_IP_OR_DOMAIN>
   ```

   This writes `ca.crt`, `ca.key`, `redis.crt`, and `redis.key` into `redis/certs/` (gitignored).

2. Create the Redis ACL file from the template, replace placeholder passwords, and restrict file ownership and permissions for UID `999` (`redis`):

   ```bash
   cp redis/users.acl.example redis/users.acl
   nano redis/users.acl
   sudo chown 999:999 redis/users.acl
   sudo chmod 600 redis/users.acl
   ```

   Keep `+info` on application users (`+@all -@dangerous +info`) because BullMQ executes `INFO` at startup to check Redis version compatibility.

3. Note on ports in `redis/redis.conf` and `docker-compose.redis.yml`:
   - Container port 6379 is not published to the EC2 host; only Hookfire containers on `shared-infra` reach it.
   - Host port 6379 maps to container TLS port 6380 (`tls-auth-clients no`), requiring encrypted TLS (`rediss://`) and ACL authentication for external clients.

## 5. Configure Root Environment (`.env`)

Create `.env` in the repository root (never commit `.env`):

```bash
cp .env.example .env
nano .env
```

Set production values:

- `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`: PostgreSQL credentials and database name (`hookfire`).
- `REDIS_HOST=redis`, `REDIS_PORT=6379`, `REDIS_USERNAME=` (blank for `default`), `REDIS_TLS=false`, `REDIS_CA_CERT_PATH=` (blank): Connects Hookfire internally to the standalone Redis container over `shared-infra`.
- `REDIS_PASSWORD`: Must match the `default` user password in `redis/users.acl`.
- `ENCRYPTION_KEY`: Exactly 32 characters for AES-256-GCM secret encryption.
- `WEBHOOK_SECRET`: Fallback HMAC secret for `/webhook-test`.
- `ALLOWED_ORIGINS`: Set to your Vercel deployment origin (for example, `https://hookfire.vercel.app`) because browsers send `Origin` on same-origin `POST`/`PATCH`/`DELETE` calls.
- `APP_URL=http://api:3000`: Keeps internal demo webhook dispatches inside the Docker network.

`docker-compose.prod.yml` constructs `DATABASE_URL` from the `POSTGRES_*` variables automatically.

## 6. Start EC2 Services

1. Start the standalone Redis stack first (this creates the `shared-infra` network):

   ```bash
   docker compose -f docker-compose.redis.yml up -d
   ```

2. Build Hookfire backend images (including the dedicated `migrator` target) and start PostgreSQL:

   ```bash
   docker compose -f docker-compose.prod.yml --profile migrate build --no-cache
   docker compose -f docker-compose.prod.yml up -d postgres
   ```

3. Apply Prisma database migrations via the dedicated `migrate` service instead of `db push`:

   ```bash
   docker compose -f docker-compose.prod.yml run --rm migrate
   ```

   If connecting fails with `P1000` authentication error because an existing `postgres_data_prod` volume was initialized with an earlier password, update the password inside PostgreSQL non-destructively:

   ```bash
   docker compose -f docker-compose.prod.yml exec postgres psql -U postgres -c "ALTER USER postgres WITH PASSWORD '<POSTGRES_PASSWORD>';"
   ```

   Never run `docker compose down -v` on production databases. The `-v` flag is destructive and permanently deletes the persistent `postgres_data_prod` volume and all historical records. Only use `down -v` for an intentional clean reset after taking a verified backup (`docker compose -f docker-compose.prod.yml exec postgres pg_dump -U postgres hookfire > backup.sql`).

4. Start the API and both background workers:

   ```bash
   docker compose -f docker-compose.prod.yml up -d
   ```

   Compose may log a harmless `Found orphan containers (hookfire-shared-redis)` warning because both Compose files run in the same directory. Do not pass `--remove-orphans`, as that would delete the standalone Redis container.

## 7. Deploy the Frontend on Vercel

1. Import the repository in Vercel and set the Root Directory to `dashboard`.
2. Leave `VITE_API_URL` unset so `dashboard/src/api/client.ts` sends relative same-origin requests.
3. Add a Vercel environment variable named `API_ORIGIN` pointing to `http://<EC2_PUBLIC_IP>` with no trailing slash. `dashboard/vercel.ts` fails the build on Vercel (`VERCEL=1`) if `API_ORIGIN` is missing.
4. At build time, `dashboard/vercel.ts` configures Vercel rewrites for `/events`, `/deliveries`, `/metrics`, `/dlq`, `/endpoints`, `/demo`, and `/webhook-test` to `API_ORIGIN`, serves Vite assets, and falls back to `/index.html`.
5. Deploy, then add the resulting `https://<project>.vercel.app` URL to `ALLOWED_ORIGINS` in the EC2 `.env` and recreate the API container (`docker compose -f docker-compose.prod.yml up -d api`).

## 8. Connecting External Projects to Shared Redis

1. Add a dedicated ACL user and key prefix in `redis/users.acl` (for example, `user projectb on >STRONG_PW ~projectb:* +@all -@dangerous +info`) and reload ACLs as `admin`:

   ```bash
   docker compose -f docker-compose.redis.yml exec redis redis-cli --user admin --no-auth-warning -a "<ADMIN_PW>" ACL LOAD
   ```

   Never grant the `admin` account to external applications. Note that logical Redis databases (`/0`, `/1`, etc.) only organize key names—they are not independent security or resource boundaries. ACL key prefix rules (`~projectb:*`) provide access isolation, while the `256mb` memory budget (`maxmemory`) is shared across all connected apps.

2. Copy `redis/certs/ca.crt` to the external project (or pass it via an environment variable) and connect over TLS to port `6379` on a separate logical database (such as `/1`):

   ```text
   rediss://projectb:STRONG_PW@<EC2_PUBLIC_IP_OR_DOMAIN>:6379/1
   ```

   For example, with Node.js `ioredis`, pass `tls: { ca: fs.readFileSync("ca.crt") }` or use `REDIS_TLS=true` and `REDIS_CA_CERT_PATH` if running another Hookfire-style service.

## 9. Verification and Upgrades

Check running containers, logs, API health, and TLS Redis connectivity:

```bash
docker compose -f docker-compose.redis.yml ps
docker compose -f docker-compose.prod.yml ps
docker compose -f docker-compose.prod.yml logs -f
curl -s http://localhost/health
openssl s_client -connect localhost:6379 -CAfile redis/certs/ca.crt </dev/null
docker compose -f docker-compose.redis.yml exec redis redis-cli --tls --cacert /etc/redis/certs/ca.crt -p 6380 --no-auth-warning -a "<HOOKFIRE_PW>" ping
docker compose -f docker-compose.redis.yml exec redis redis-cli --user admin --no-auth-warning -a "<ADMIN_PW>" INFO memory
```

To deploy backend updates:

```bash
git pull
docker compose -f docker-compose.prod.yml down
docker compose -f docker-compose.prod.yml --profile migrate build --no-cache
docker compose -f docker-compose.prod.yml up -d postgres
docker compose -f docker-compose.prod.yml run --rm migrate
docker compose -f docker-compose.prod.yml up -d
```

## 10. Logging and Future Hardening

- The API and workers emit structured JSON logs via Pino to stdout/stderr, capped by Docker's `json-file` driver (`max-size: 10m`, `max-file: 2`).
- Future improvements: attach a custom domain to EC2 with HTTPS termination in front of port `80` (for direct cross-origin API calls without Vercel routing), automate `pg_dump` backups to S3, and configure CI/CD deployments.
