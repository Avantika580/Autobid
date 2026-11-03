// Starts several independent app servers (each with its own DB pool, Socket.IO, RabbitMQ
// connection and instance id) and workers, all sharing one MySQL and one RabbitMQ:
// the same topology as `docker compose up --scale app=3`, but in-process for tests.
const fs = require("fs");
const os = require("os");
const path = require("path");
const mysql = require("mysql2/promise");
const { loadConfig } = require("../../config");
const { createApp } = require("../../app");
const { Bus } = require("../../lib/bus");
const { MySQLSessionStore } = require("../../lib/mysqlSessionStore");
const { MySQLRateLimitStore } = require("../../lib/mysqlRateLimitStore");
const { startOutboxPublisher } = require("../../lib/outbox");
const { startNotificationConsumer } = require("../../lib/notifications");

const RABBITMQ_URL = process.env.RABBITMQ_URL || "";
const quiet = { log() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dbOpts = () => ({
  host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.TEST_DB_NAME,
});

async function startInstance(id, { url = RABBITMQ_URL, rateMax = 100000 } = {}) {
  const pool = mysql.createPool({ ...dbOpts(), connectionLimit: 10 });
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "autobid-c-"));
  const config = { ...loadConfig({ NODE_ENV: "test", LOGIN_RATE_LIMIT_MAX: String(rateMax) }), uploadDir, instanceId: id, distributed: true, rabbitmqUrl: url };
  const bus = new Bus({ url, instanceId: id, log: quiet });
  const sessionStore = new MySQLSessionStore(pool);
  const ctx = createApp({ pool, config, sessionStore, bus, rateLimitStore: new MySQLRateLimitStore(pool) });
  await bus.start();
  await new Promise((r) => ctx.server.listen(0, r));
  return {
    id, pool, bus, ...ctx, base: `http://127.0.0.1:${ctx.server.address().port}`,
    async close() {
      sessionStore.close(); await bus.close(); ctx.io.close();
      await new Promise((r) => ctx.server.close(r)); await pool.end(); fs.rmSync(uploadDir, { recursive: true, force: true });
    },
  };
}

async function startWorker(id, { intervalMs = 100 } = {}) {
  const pool = mysql.createPool({ ...dbOpts(), connectionLimit: 5 });
  const bus = new Bus({ url: RABBITMQ_URL, instanceId: "worker-" + id, log: quiet });
  await bus.start();
  startNotificationConsumer(pool, bus);
  const publisher = startOutboxPublisher(pool, bus, { intervalMs, log: quiet });
  return { id, bus, async close() { publisher.stop(); await bus.close(); await pool.end(); } };
}

async function waitFor(fn, { timeout = 8000, every = 80 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await sleep(every);
  }
}

module.exports = { RABBITMQ_URL, startInstance, startWorker, waitFor, sleep, dbOpts };
