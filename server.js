const mysql = require("mysql2/promise");
const { loadConfig } = require("./config");
const { MySQLSessionStore } = require("./lib/mysqlSessionStore");
const { createApp } = require("./app");
const { Bus } = require("./lib/bus");
const { MySQLRateLimitStore } = require("./lib/mysqlRateLimitStore");

const config = loadConfig();
const pool = mysql.createPool({
  ...config.db,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// MySQL may still be starting (e.g. under Docker Compose), so retry a few times.
async function waitForDb(attempts = 15, delayMs = 2000) {
  for (let i = 1; i <= attempts; i++) {
    try {
      const conn = await pool.getConnection();
      conn.release();
      console.log("✅ MySQL pool connected");
      return;
    } catch (err) {
      console.error(`MySQL not ready (attempt ${i}/${attempts}): ${err.code || err.message}`);
      if (i === attempts) throw err;
      await sleep(delayMs);
    }
  }
}

(async () => {
  await waitForDb();
  // Sessions in MySQL (table created by migrations/003): they survive restarts and
  // deploys, and don't leak memory like express-session's default MemoryStore.
  const sessionStore = new MySQLSessionStore(pool, { ttlMs: 8 * 60 * 60 * 1000 });

  // Distributed mode (RABBITMQ_URL set): shared event bus + shared rate-limit counters.
  // The app never depends on the broker to accept bids, so a broker outage only delays
  // cross-server realtime events and notifications.
  let bus = null, rateLimitStore;
  if (config.distributed) {
    bus = new Bus({ url: config.rabbitmqUrl, instanceId: config.instanceId });
    rateLimitStore = new MySQLRateLimitStore(pool);
    setInterval(() => rateLimitStore.prune().catch(() => {}), 10 * 60 * 1000).unref();
  }

  const { server, runCloser } = createApp({ pool, config, sessionStore, bus, rateLimitStore });
  if (bus) await bus.start();

  // Close expired auctions now (catches up after a restart) and then every minute.
  runCloser();
  const timer = setInterval(runCloser, 60_000);

  server.listen(config.port, () => console.log(`🚀 Server ${config.instanceId} running at http://localhost:${config.port}${config.distributed ? " (distributed mode)" : ""}`));

  const shutdown = () => {
    clearInterval(timer);
    if (bus) bus.close();
    sessionStore.close();
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
})().catch((err) => {
  console.error("Startup failed:", err);
  process.exit(1);
});
