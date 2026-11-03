// Background worker (run as its own process / container: `node worker.js`).
//  1. Outbox publisher: moves committed events from MySQL to RabbitMQ.
//  2. Notification consumer: turns events into in-app notifications.
// Run as many copies as you like: the publisher uses SKIP LOCKED and the consumer
// is a competing consumer on one queue, and both are idempotent.
const mysql = require("mysql2/promise");
const { loadConfig } = require("./config");
const { Bus } = require("./lib/bus");
const { startOutboxPublisher } = require("./lib/outbox");
const { startNotificationConsumer } = require("./lib/notifications");

(async () => {
  const config = loadConfig();
  if (!config.rabbitmqUrl) { console.error("RABBITMQ_URL is not set; the worker has nothing to do."); process.exit(1); }
  const pool = mysql.createPool({ ...config.db, waitForConnections: true, connectionLimit: 5, queueLimit: 0, enableKeepAlive: true });
  for (let i = 1; ; i++) { // wait for MySQL
    try { (await pool.getConnection()).release(); break; }
    catch (err) { if (i >= 15) throw err; console.error(`MySQL not ready (${err.code || err.message}), retry ${i}`); await new Promise((r) => setTimeout(r, 2000)); }
  }
  const bus = new Bus({ url: config.rabbitmqUrl, instanceId: "worker-" + config.instanceId });
  await bus.start();
  startNotificationConsumer(pool, bus);
  const publisher = startOutboxPublisher(pool, bus);
  console.log(`✅ Worker ${config.instanceId} running (outbox publisher + notification consumer)`);

  const shutdown = async () => { publisher.stop(); await bus.close(); await pool.end().catch(() => {}); process.exit(0); };
  process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
})().catch((err) => { console.error("Worker failed:", err); process.exit(1); });
