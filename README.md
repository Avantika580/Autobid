# AutoBid — Distributed Real-Time Car Auction Platform

A real-time auction application where sellers list cars, administrators approve listings, and buyers place competing bids. Auctions close automatically and record the winning bidder.

[![CI](https://github.com/Avantika580/Autobid/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Avantika580/Autobid/actions/workflows/ci.yml)

**Stack:** Node.js 22 · Express 5 · MySQL 8 · Socket.IO · RabbitMQ · Nginx · Tailwind CSS · Docker Compose · GitHub Actions

## Features

| Role | Functionality |
|---|---|
| Buyer | Browse approved auctions, bid in real time, view bid history, winning bids and won auctions. |
| Seller | Upload car photos and details, submit listings, track approval status, bids and winners. |
| Admin | Approve or reject listings; monitor auction statistics and charts. |

**Workflow:** Seller submits → Admin approves → Buyers bid → Deadline passes → Winner recorded.

## Architecture

AutoBid supports a single-server setup or an opt-in distributed topology with three application replicas and two background workers by default.

```text
                  +--> App server 1 --+
Browser --> Nginx +--> App server 2 --+--> MySQL (data, sessions, locks, outbox)
                  +--> App server 3 --+     ^
                          |    ^            |
                          v    |            |
                        RabbitMQ <--- Background workers
                        (events)     (outbox + notifications)
```

| Engineering challenge | Implementation |
|---|---|
| Concurrent bids | MySQL transactions and row-level locks (`SELECT ... FOR UPDATE`); re-read the highest bid inside the transaction. Minimum increment: ₹10,000. |
| Auction closure | Scheduled closer shares the bid lock and records the winner atomically. A named MySQL lock coordinates replica sweeps. |
| Cross-server live updates | Socket.IO broadcasts after commit; RabbitMQ fanout relays events to other replicas. |
| Reliable notifications | Transactional outbox, persistent messages, publisher confirms, manual acknowledgements, retry/backoff and dead-letter queue. |
| Duplicate events | Idempotent consumers with a unique `(event_id, user_id)` constraint. |
| Shared authentication | MySQL-backed sessions and distributed rate-limit counters. |
| Concurrent migrations | Named MySQL lock and migration history prevent duplicate execution. |

**Failure handling:** If a replica fails, Nginx routes traffic to healthy replicas. During a broker outage, bidding continues and notifications accumulate in the outbox until a worker can deliver them. Live updates fall back to local broadcasts and periodic API refreshes. A database outage returns HTTP 503 rather than accepting invalid bids.

**Security:** bcrypt password hashing, role-based authorization, session rotation, HttpOnly/SameSite cookies, configurable Secure cookies, rate limiting, Helmet headers, environment-based secrets, and file-signature checks. Sellers can upload up to 10 JPEG/PNG/WebP images of 5 MB each; invalid uploads are cleaned up. Graceful shutdown and a database-aware health endpoint support operation.

## Quick start

### Docker (recommended)

Copy `.env.example` to `.env` (PowerShell: `Copy-Item .env.example .env`). Set `MYSQL_ROOT_PASSWORD`, `DB_USER`, `DB_PASSWORD` and a strong `SESSION_SECRET` of at least 32 characters. Never commit real credentials.

```bash
docker compose up --build -d
docker compose exec -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD='your-strong-password' app node scripts/create-admin.js
```

Open http://localhost:3017. The application migrates the database on startup; named Docker volumes persist uploads and data. Inspect logs with `docker compose logs --tail=100 app`.

### Distributed mode

Also set `RABBITMQ_PASSWORD` (letters and digits only) in `.env`. Run this instead of the single-server stack:

```bash
docker compose -f docker-compose.distributed.yml up --build -d
docker compose -f docker-compose.distributed.yml exec --index 1 -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD='your-strong-password' app node scripts/create-admin.js
```

Application: http://localhost:3017 · RabbitMQ management (local only): http://localhost:15672. Use `/healthz` or the `X-Served-By` response header to identify the replica. After scaling replicas, restart Nginx so it re-resolves the upstreams.

### Run without Docker

Prerequisites: Node.js 22+, MySQL 8 (or MariaDB 10.6+). In the database shell:

```sql
CREATE DATABASE autobid CHARACTER SET utf8mb4;
CREATE USER 'autobid_app'@'localhost' IDENTIFIED BY 'choose-a-password';
GRANT ALL ON autobid.* TO 'autobid_app'@'localhost';
```

Configure `.env` with the matching database credentials and a strong session secret, then run:

```bash
npm ci
npm run migrate
ADMIN_USERNAME=admin ADMIN_PASSWORD='your-strong-password' npm run create-admin
npm start
```

PowerShell admin setup: `$env:ADMIN_USERNAME="admin"; $env:ADMIN_PASSWORD="your-strong-password"; npm run create-admin`.

### Optional demo data

`npm run seed:demo` loads 5 demo accounts, 7 cars and 12 bids, including illustrated vehicle placeholders. Re-running resets the demo records and refreshes auction times. Demo login: `buyer1`, `seller1` or `admin1`, with password `demo1234` (customize with `DEMO_PASSWORD`).

For an isolated local Docker demo only, run `docker compose exec -e ALLOW_DEMO_SEED=true app node scripts/seed-demo.js`. Demo seeding is blocked in production by default. Do not seed public or production deployments with demo credentials.

## Testing & CI/CD

**Verified on main:** [GitHub Actions run](https://github.com/Avantika580/Autobid/actions/runs/50475620600).

| Verification | Result |
|---|---|
| Unit and API | 19/19 passed |
| MySQL/RabbitMQ integration | 32/32 passed, including 10 distributed tests |
| Single-server Docker build and smoke test | Passed |
| Distributed Docker build and smoke test | Passed |
| npm dependency audit | 0 reported vulnerabilities in the verified run |

**51 automated tests passed; zero failures or skips.** CI runs on pushes to main and pull requests, using Node.js 22, MySQL 8.4 and RabbitMQ.

Coverage includes role authorization, input validation, uploads, database outage handling, session persistence, simultaneous bids (20 same-auction bids; 12 across three replicas), auction closure races, cross-server event delivery, duplicate message handling, broker reconnection, outbox recovery and concurrent migrations. Smoke tests verify both Compose configurations and HTTP/database health.

```bash
npm test
# Use an isolated database ending in _test, never production data.
TEST_DB_NAME=autobid_test DB_USER=autobid_app DB_PASSWORD=... RABBITMQ_URL=amqp://user:password@localhost:5672 npm run test:integration
```

Set equivalent environment variables using `$env:NAME` in PowerShell. Grant the test account access to the test database and the isolated `autobid_mig_test` scratch database (literal underscores in database-level grant patterns). The scratch database is recreated by the migration test. Distributed tests skip locally without a broker; CI rejects skips.

## Database performance

`npm run benchmark` compares query plans and mean latency before and after indexing 300,000 synthetic bids and 3,000 cars on MySQL 8.0.46. These are local benchmark results, not production throughput targets.

| Query | Before | After |
|---|---:|---:|
| Highest bid lookup | 1.17 ms | 0.43 ms (~2.7× faster) |
| Car bid history | 1.60 ms | 0.86 ms |
| Due-auction lookup | 1.44 ms | 0.56 ms |
| Buyer bid history | 4.68 ms | 4.59 ms |
| Showroom listings | 1.44 ms | 1.09 ms |

The composite indexes `(car_id, amount)` and `(status, auction_end)` provided the clearest improvements; due-auction lookup changed from a full scan (~3,000 rows) to a range scan (~300 rows). Other indexes provided smaller gains.

## API reference

| Method / endpoint | Access | Purpose |
|---|---|---|
| POST /signup, POST /login, GET /logout, GET /session-info | Public | Authentication (signup for buyer/seller) |
| GET /cars, GET /cars/:id, GET /api/bids/:carId | Public* | Auction listings, details, bid history |
| POST /add-car | Seller | Submit a listing and images (multipart) |
| GET /seller/cars | Seller | Listings and bid status |
| POST /api/bid | Buyer | Submit carId and amount |
| GET /buyer/history, GET /buyer/wins | Buyer | Bid history and won auctions |
| GET /admin/cars, GET /admin/stats | Admin | Listings, moderation queue and metrics |
| POST /admin/approve-car, POST /admin/reject-car | Admin | Moderate pending listings |
| GET /notifications, POST /notifications/read | Signed-in user | In-app notifications |
| GET /healthz | Public | Liveness, DB and broker status |

*Pending/rejected listings are restricted to owners and admins. Socket.IO clients join auctions with `joinRoom(carId)` and receive `bidUpdate` and `auctionClosed` events.

## Project layout

```text
app.js / server.js     Express app and process startup
worker.js              Outbox publisher and notification consumer
config.js              Environment configuration
lib/                   Bidding, migrations, sessions, broker, outbox, notifications
db/ / migrations/      Database schema and indexes
scripts/               Admin setup, migrations, demo data, benchmark
public/                Buyer, seller, admin and public pages
test/                  Unit, API and integration tests
deploy/                Nginx configuration
.github/workflows/     CI workflow
```

## Architectural trade-offs & future improvements

- **High availability:** MySQL, RabbitMQ and Nginx are single points of failure in the current topology. Add database replication/failover, broker clustering and redundant load balancers.
- **Distributed storage:** Replace shared local Docker uploads with object storage (e.g., S3) for multi-host deployment.
- **Horizontal scaling:** IP-hash balancing can concentrate clients behind one NAT; tune balancing and connection pools (10 per app, 5 per worker).
- **Event delivery:** At-least-once delivery with idempotent consumers; real-time broadcasting is best-effort. Notifications are in-app only; email/SMS and payments are future work. Sales are completed off-platform.
- **Security hardening:** Add explicit CSRF tokens and a Content Security Policy before public production use. If an earlier version's publicly seeded admin password was ever used, rotate it.
- **Deployment & validation:** No public deployment or full real-browser UI validation is documented. Sustained distributed load, service restarts under load and multi-machine failover remain untested. For an HTTPS deployment, configure secure cookies, trusted proxy settings and persistent upload storage.

## Frontend development

Install with `npm ci` on Node 22.12+ and run `npm run build` after editing the UI.
`npm start` and `npm test` build the frontend automatically. The Docker build compiles assets in a separate stage.
React and TypeScript in `ui/main.tsx` render navigation, account forms and the footer.
Vite bundles the locally hosted font, icons and Tailwind styles into `public/ui/`.
Existing marketplace pages still use their original Express routes and progressively adopt the shared components.
