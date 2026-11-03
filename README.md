# AutoBid — online car auction

A real-time car auction platform. Sellers list cars, an admin approves them, buyers bid live, and the
server closes each auction at its deadline and records the winner.

**Stack:** Node.js 22 · Express 5 · MySQL 8 · Socket.IO · RabbitMQ (distributed mode) · nginx · Tailwind (CDN) · Docker Compose · GitHub Actions

## What it does

| Role | Can do |
|------|--------|
| **Buyer** | Browse live auctions, view details, place bids (live updates), see bid history with *Winning / Outbid / Won / Lost* status, see won auctions |
| **Seller** | List a car (images + details), track each listing's status, bids and winner |
| **Admin** | Review pending listings (photos, details, seller) and approve/reject; dashboard stats and charts |

Flow: `seller lists (pending)` → `admin approves (live)` → `buyers bid` → `deadline passes → closed, winner recorded`.

## Run it locally (Windows / macOS / Linux)

Prerequisites: Node.js 22+, MySQL 8 (or MariaDB 10.6+).

```bash
# 1. Create a database and a user for the app (run in the MySQL shell as root)
CREATE DATABASE autobid CHARACTER SET utf8mb4;
CREATE USER 'autobid_app'@'localhost' IDENTIFIED BY 'choose-a-password';
GRANT ALL ON autobid.* TO 'autobid_app'@'localhost';

# 2. Configure
cp .env.example .env          # Windows: copy .env.example .env
#    edit .env: DB_USER, DB_PASSWORD and a 32+ char SESSION_SECRET
#    (node -e "console.log(require('crypto').randomBytes(48).toString('hex'))")

# 3. Install, create tables, create your admin account, start
npm install
npm run migrate
ADMIN_USERNAME=admin ADMIN_PASSWORD='a-long-passphrase' npm run create-admin
npm start                     # http://localhost:3017
```
On Windows PowerShell set the admin variables first: `$env:ADMIN_USERNAME="admin"; $env:ADMIN_PASSWORD="a-long-passphrase"; npm run create-admin`.

`npm run migrate` applies `db/schema.sql` and `migrations/*.sql` exactly once each (tracked in a
`schema_migrations` table). It is safe on a database you already created by hand: "already exists"
errors are treated as "already applied".

> **Security note:** earlier versions of `schema.sql` seeded an admin with a default password that was
> committed to a public repository. That seed is gone. If you ever used that account anywhere real,
> change its password with `npm run create-admin` (same username) and treat the old one as public.

## Demo data

```bash
npm run seed:demo
```
Loads 5 accounts, 7 cars and 12 bids so every screen has something to show (re-running resets it and
refreshes the auction times). Accounts, all with password `demo1234`:

| Username | Role | What you'll see |
|---|---|---|
| `buyer1` | buyer | Winning on the Fortuner, outbid on the Nexon, lost the Seltos, won the City |
| `rahul_k`, `priya_s` | buyer | Rival bidders |
| `seller1` | seller | Owns all 7 listings (4 live, 1 pending, 2 closed) |
| `admin1` | admin | Has the XUV700 waiting for approval |

Set `DEMO_PASSWORD` to use a different password. The demo accounts use a well-known password, so the script
**refuses to run when `NODE_ENV=production`** unless `ALLOW_DEMO_SEED=true`. With Docker (which runs in
production mode): `docker compose exec -e ALLOW_DEMO_SEED=true app node scripts/seed-demo.js`.

## Run with Docker

```bash
cp .env.example .env     # set MYSQL_ROOT_PASSWORD, DB_USER, DB_PASSWORD, SESSION_SECRET (32+ chars)
docker compose up --build -d
docker compose exec -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD='a-long-passphrase' app node scripts/create-admin.js
# open http://localhost:3017
```
The app container runs `npm run migrate` on every start, then the server. After editing any file
(e.g. a page in `public/`), rebuild: `docker compose up --build -d`. Logs: `docker compose logs --tail=100 app`.
Uploaded images and the database live in named volumes (`uploads`, `dbdata`) and survive restarts.

## Tests

```bash
npm test                  # 19 unit + API tests, no database needed
npm run test:integration  # 32 tests against a REAL MySQL (+ RabbitMQ for the 10 distributed tests)
```

Integration tests need a throwaway database whose name **must end in `_test`** (the helpers refuse
anything else, so your real data can't be touched). Give the user permission on it, then:

```bash
# MySQL shell: GRANT ALL ON `autobid_test`.* TO 'autobid_app'@'localhost';
TEST_DB_NAME=autobid_test DB_USER=autobid_app DB_PASSWORD=... npm run test:integration
# PowerShell: $env:TEST_DB_NAME="autobid_test"; $env:DB_USER="autobid_app"; $env:DB_PASSWORD="..."; npm run test:integration
```
The database is created if missing and migrated automatically.
The 10 distributed tests additionally need a RabbitMQ and are skipped without one:
`RABBITMQ_URL=amqp://user:password@localhost:5672` (CI provides one).

What they cover:
- **Unit/API (fake DB):** bid rules, auction-closing logic, authentication/authorisation on every protected route, input validation, database-outage handling (503 instead of crashing).
- **Concurrency (real MySQL):**
  - 20 simultaneous identical bids → exactly one accepted.
  - 20 simultaneous bids at different amounts → the database ledger is strictly increasing, and the highest bid is always accepted.
  - Bids on different cars proceed in parallel.
  - Bids hammering a car while the closer runs → no bid lost, winner always equals the top bidder.
- **Workflow (real MySQL):** the full seller → admin → buyer → close path, upload rejection (fake images, wrong types, bad fields, no leftover files), role-gated pages, dashboards, Socket.IO events only after commit.
- **Sessions:** the MySQL session store (round-trip, expiry, pruning, corrupt rows).

CI (`.github/workflows/ci.yml`, at the repository root) runs all of the above on a MySQL 8.4 service, plus `npm audit` and a Docker Compose smoke test.

## How it works

**Concurrent bidding.** `POST /api/bid` opens a transaction and locks the car row with
`SELECT … FOR UPDATE`. Competing bids on the same car queue on that lock; each then re-reads the
current highest bid *inside the transaction* before inserting. So a bid is accepted only if it beats the
latest committed bid by the minimum increment (₹10,000). Bids on other cars use other connections and
don't wait. The Socket.IO broadcast is sent only **after** the commit, so no one is ever told about a
bid that could still roll back.

**Auction closing.** A job runs at startup and every minute. It locks due cars (`FOR UPDATE`, the same
lock bids take), picks the highest bid (earliest wins ties), and sets `status='closed'` and `winner_id`
in one transaction; cars with no bids close with no winner. Because bidding and closing share the row
lock and the same clock (the app's, not MySQL's `NOW()`), a bid can't slip in half-way. It's idempotent
and safe if two instances run. A database outage just skips a tick.

**Security.** bcrypt password hashes; server-side sessions stored in MySQL (they survive restarts;
`HttpOnly`, `SameSite=Lax`, `Secure` when `COOKIE_SECURE=true`; new session ID on login); role checks on
every protected route *and* page, enforced server-side; login/signup rate limiting; Helmet headers;
secrets only from environment variables (the server won't start without a 32+ char `SESSION_SECRET`);
uploads limited to JPEG/PNG/WebP, 5 MB, 10 files, verified by file signature (not just the claimed
type), stored under random names, and removed on any validation failure; pending/rejected listings are
visible only to their owner and admins; all page code builds text with `textContent`, never HTML
injection; generic errors with no stack traces.

**Reliability.** The database pool survives outages (`503` + retry hint rather than a crash); startup and
`npm run migrate` wait for MySQL to come up; graceful shutdown on `SIGTERM`; health check at `/healthz`.

## Distributed mode (several servers)

AutoBid can run as a small distributed system: **N identical app servers behind a load balancer, a message
broker between them, and background workers**, all sharing one MySQL. It is opt-in (set `RABBITMQ_URL`);
without it the app runs as the single server described above.

```
                      +--> app server 1 --+
 browser --> nginx ---+--> app server 2 --+--> MySQL  (source of truth: data, sessions, locks, outbox)
 (ip_hash, WebSocket) +--> app server 3 --+      ^
                              |    ^             |
                       realtime events           | outbox rows
                              v    |             |
                           RabbitMQ <--- worker(s) (publish outbox, create notifications)
```

**What each piece does**

| Problem when you have several servers | How AutoBid solves it |
|---|---|
| Which server holds my login? | Sessions are stored in MySQL, so any server accepts any cookie. No sticky sessions needed for logins. |
| A bid lands on server A, but I'm watching on server B | After the bid commits, A publishes to a RabbitMQ **fanout** exchange. Every server re-emits it to its own Socket.IO clients (the origin skips its own message, so nobody gets it twice). Best-effort: pages also re-fetch from the API. |
| Two servers accept bids at once | Unchanged: the car row lock (`SELECT ... FOR UPDATE`) lives in MySQL, so it works across servers. |
| Every server runs the auction-closer timer | A named MySQL lock (`GET_LOCK`) lets one server sweep at a time; the row locks keep it correct even without it. |
| "Tell the outbid bidder, and never lose it" | **Transactional outbox**: the event row is inserted in the *same transaction* as the bid or the auction close. A worker publishes it to RabbitMQ (persistent messages, publisher confirms), another consumer writes an in-app notification. Manual acks, retry with backoff, dead-letter queue. |
| RabbitMQ delivers a message twice | Consumers are idempotent (`UNIQUE(event_id, user_id)`), so the user is notified once. |
| Login brute-force limit counted per server | Rate-limit counters live in MySQL, shared by all servers. |
| All replicas run migrations at startup | A named lock lets exactly one apply them; the others find them done. |

**Failure behaviour (each one is covered by a test or by the local nginx run, see below)**

| If this fails... | ...this happens |
|---|---|
| An app server dies | nginx sends the client to another server; the same login cookie keeps working. |
| RabbitMQ is down | **Bidding keeps working.** Cross-server live updates fall back to local-only (pages re-fetch within 60 s), and notifications wait in the outbox and are delivered after the broker returns. Servers and workers reconnect automatically. |
| A worker dies / no worker running | Events accumulate in the outbox; any worker that starts later delivers them. |
| MySQL is down | Bids get a 503 "try again" (never a wrong result); servers and the closer recover on their own. |

**Run it with Docker** (nginx + 3 app servers + 2 workers + MySQL + RabbitMQ):

```bash
cp .env.example .env     # also set RABBITMQ_PASSWORD (letters and digits only)
docker compose -f docker-compose.distributed.yml up --build -d
docker compose -f docker-compose.distributed.yml exec --index 1 -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD='a-long-passphrase' app node scripts/create-admin.js
# open http://localhost:3017      RabbitMQ UI (this machine only): http://localhost:15672
# more servers:   docker compose -f docker-compose.distributed.yml up -d --scale app=5 && docker compose -f docker-compose.distributed.yml restart nginx
```
The `X-Served-By` response header (and `/healthz`) shows which server answered. Your single-server `docker-compose.yml` is unchanged.

**Without Docker**, start RabbitMQ, then `RABBITMQ_URL=amqp://... PORT=3101 npm start`, repeat on other ports,
run `node worker.js`, and point any reverse proxy at the servers (`deploy/nginx.conf` is a template).

**What I verified (and what I didn't)**
- `test/integration/distributed.test.js` (10 tests) starts **3 app servers + workers** against one real MySQL 8 and one real RabbitMQ and checks: sessions across servers; a bid on server C reaching watchers on A, B and C exactly once; 12 simultaneous bids over 3 servers staying consistent; one outbid notification even with two competing workers; three servers closing at once closing each auction once; duplicate-message idempotency; bids working with no broker and the outbox draining when a worker returns; reconnection after a dropped broker connection; the shared rate limiter; four replicas migrating concurrently. I also broke three of these features on purpose and confirmed the matching tests fail.
- I ran **3 real `server.js` processes + a worker behind a real nginx** (Ubuntu's nginx 1.24, `ip_hash`), and confirmed: traffic spreads over all 3; one client sticks to one server; a live bid reaches a watcher on a *different* server through nginx WebSockets; the outbid notification appears; killing the server I was connected to kept my session working on another one.
- **Not verified:** `docker-compose.distributed.yml` and its CI job have not been run (no Docker in my sandbox; the YAML is validated and the same processes were run natively). Not tested: RabbitMQ or MySQL **restarting** mid-test under load, multiple *machines*, or sustained load in distributed mode.

**Limits of this design**
- **MySQL is a single point of failure** (and the throughput ceiling). Replication/failover is not implemented; a managed database with a replica would be the next step.
- **One RabbitMQ node, one nginx.** Both are single points of failure here; production would cluster/replicate them.
- **Uploads use a shared Docker volume**, which only works on one host. Across several machines use object storage (S3 or similar).
- **`ip_hash` stickiness** is by client network (first 3 octets): users behind one corporate NAT share a server, and after `--scale` you must restart nginx so it sees the new replicas.
- **Delivery is at-least-once, realtime is best-effort**, and notifications are **in-app only** (no email/SMS yet). Outbox delay is about 0.3 s.
- Each app replica holds up to 10 MySQL connections and each worker 5; with many replicas raise MySQL's `max_connections` or lower the pool size.

## API

| Method & path | Who | Purpose |
|---|---|---|
| `POST /signup`, `POST /login`, `GET /logout`, `GET /session-info` | anyone | Authentication (signup = buyer/seller only) |
| `GET /cars`, `GET /cars/:id`, `GET /api/bids/:carId` | anyone | Live listings, one car, bid history (pending/rejected cars are owner/admin only) |
| `POST /add-car` (multipart) | seller | Create a listing (starts *pending*) |
| `GET /seller/cars` | seller | My listings with highest bid, bid count, winner |
| `POST /api/bid` `{carId, amount}` | buyer | Place a bid |
| `GET /buyer/history`, `GET /buyer/wins` | buyer | My bids with computed status; auctions I won |
| `GET /admin/cars?status=pending\|approved\|rejected\|closed\|all` | admin | Moderation queue / all auctions |
| `POST /admin/approve-car`, `POST /admin/reject-car` `{carId}` | admin | Moderate a *pending* listing (cannot reopen closed ones) |
| `GET /admin/stats` | admin | Counts, totals, bids per day |
| `GET /notifications`, `POST /notifications/read` | any signed-in user | In-app notifications (outbid, won, sold); filled by the worker in distributed mode |
| `GET /healthz` | anyone | Liveness + DB check (also reports the server id and broker status) |

Socket.IO: clients `joinRoom(carId)`; the server emits `bidUpdate` and `auctionClosed` (the UI treats them
as hints and re-fetches from the API; the database is the source of truth).

## Database performance (measured)

`npm run benchmark` seeds 300,000 bids / 3,000 cars into a scratch database and compares `EXPLAIN` and
average latency before and after `migrations/001_indexes.sql`. Result on **MySQL 8.0.46**, one local run
(synthetic random data on a sandbox machine, so treat absolute times as indicative; the plans and the
ratios are the meaningful part):

| Query | Before | After |
|---|---|---|
| Highest bid for a car (runs on **every** bid) | `ref` on FK index, ~105 rows, 1.17 ms | `ref` on `idx_bids_car_amount`, ~96 rows, 0.43 ms |
| Bid history for a car page | ~99 rows, 1.60 ms | ~99 rows, 0.86 ms |
| Auction closer: due auctions | **full scan**, 3000 rows, 1.44 ms | **range scan** on `idx_cars_status_auction_end`, 300 rows, 0.56 ms |
| Buyer dashboard: my bids | ~1550 rows, 4.68 ms | ~1540 rows, 4.59 ms (no real change) |
| Cars of one showroom | 3000 rows, 1.44 ms | 3000 rows, 1.09 ms (no real change) |

Honest reading: the composite `(car_id, amount)` and `(status, auction_end)` indexes pay off; the other
two indexes in the migration add little, because InnoDB already creates an index for every foreign key.
(MariaDB 10.11 gave the same picture.) Absolute gains are small at this data size; they grow with the table.

## Project layout

```
worker.js             Background worker: outbox publisher + notification consumer (distributed mode)
app.js                Express app factory (routes, auth, uploads, sockets, closer)
server.js             Process entry: DB wait, session store, closer timer, graceful shutdown
config.js             Environment config (loadConfig / loadDbConfig)
lib/                  bidding rules, auction closer, migrations runner, session store, RabbitMQ bus, outbox,
                      notifications, shared rate-limit store, DB error classes
db/schema.sql         Base tables       migrations/  Indexes, listing details, sessions
scripts/              migrate, create-admin, explain-benchmark
public/               The pages (index, browse, car-details, login, signup, buyer, seller, admin)
test/                 unit/, api/, integration/, helpers/
Dockerfile · docker-compose.yml (single server) · docker-compose.distributed.yml · deploy/nginx.conf · ../.github/workflows/ci.yml
```

## Deploying

Any host that runs Docker or Node 22 plus MySQL works (Render, Railway, Fly.io, a VPS). Set the
variables from `.env.example`; in production use `COOKIE_SECURE=true` and `TRUST_PROXY=true` behind
HTTPS, and mount persistent storage at `public/uploads` (or set `UPLOAD_DIR`) so images survive deploys.
`npm run migrate` runs automatically in the Docker image.

## Known limitations (read before calling it "production")

- **Not deployed.** I could not deploy it for you; deployment, a public URL and a hosted demo are still yours to do.
- **Docker and CI were not executed end-to-end by me.** The sandbox has no Docker. I validated the YAML, simulated the exact container start sequence (migrate → server → health → admin login → SIGTERM exit 0) against fresh MySQL 8.0 and MariaDB 10.11 databases, and ran every test suite on both. The first real `docker compose up` and first CI run are the true test; if either fails, the logs will show why.
- **No real browser testing.** The pages were exercised by running their actual scripts in jsdom against the live server (all checks passed), but layout and the CDN-loaded Tailwind/Chart.js were not seen in a browser.
- **No CSRF tokens.** State-changing requests rely on `SameSite=Lax` cookies and JSON/multipart content types. Add a token (e.g. double-submit) before exposing it to untrusted browsers at scale.
- **No Content-Security-Policy.** The pages use inline scripts and CDN assets; enabling CSP needs the frontend refactored first. Tailwind/Chart.js load from CDNs.
- **No payments, notifications or email.** A winner is recorded; completing the sale happens off-platform. (Notifications are in-app only. RabbitMQ is used, but only in the opt-in distributed mode below.)
- **Images are stored on local disk** (volume), not object storage.
- **Min bid increment is fixed at ₹10,000**, auctions are 3 days, and `auction_end` has one-second resolution.
- **Seeded accounts:** none. Create the admin with `npm run create-admin`; others sign up through the site.
