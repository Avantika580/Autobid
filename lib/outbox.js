// Transactional outbox.
// Writers insert an event row inside their own DB transaction (enqueueEvent);
// publishPending() later moves committed rows to RabbitMQ. A crash or broker outage
// between "committed" and "published" loses nothing: the row is still pending.
// Publishing is at-least-once, so consumers must be idempotent (the notification
// worker is, via a UNIQUE key).
const crypto = require("crypto");

async function enqueueEvent(conn, type, payload) {
  await conn.query("INSERT INTO outbox (event_id, type, payload, created_at) VALUES (?, ?, ?, ?)",
    [crypto.randomUUID(), type, JSON.stringify(payload), new Date()]);
}

async function publishPending(pool, bus, { batch = 50 } = {}) {
  const conn = await pool.getConnection();
  let published = 0;
  try {
    await conn.beginTransaction();
    // SKIP LOCKED: several workers can run at once and each takes different rows.
    const [rows] = await conn.query(
      "SELECT id, event_id, type, payload FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT ? FOR UPDATE SKIP LOCKED",
      [batch]);
    try {
      for (const r of rows) {
        const payload = typeof r.payload === "string" ? JSON.parse(r.payload) : r.payload;
        await bus.publishDomain(r.type, { eventId: r.event_id, type: r.type, payload }, r.event_id);
        await conn.query("UPDATE outbox SET published_at = ? WHERE id = ?", [new Date(), r.id]);
        published++;
      }
    } catch (err) {
      await conn.commit(); // keep the rows already published; the failed one stays pending
      throw err;
    }
    await conn.commit();
    return published;
  } catch (err) {
    try { await conn.rollback(); } catch (_) { /* already committed */ }
    throw err;
  } finally {
    conn.release();
  }
}

function startOutboxPublisher(pool, bus, { intervalMs = 300, log = console } = {}) {
  let stopped = false, timer = null, lastPrune = 0;
  const tick = async () => {
    let delay = intervalMs;
    try {
      const n = await publishPending(pool, bus);
      if (n === 50) delay = 0; // more waiting: go again immediately
      if (Date.now() - lastPrune > 3600e3) {
        lastPrune = Date.now();
        await pool.query("DELETE FROM outbox WHERE published_at IS NOT NULL AND published_at < ?", [new Date(Date.now() - 24 * 3600e3)]);
      }
    } catch (err) {
      delay = Math.min(intervalMs * 10, 3000); // broker or DB trouble: back off, rows stay pending
      if (!/broker unavailable/.test(err.message)) log.warn("outbox publish error: " + (err.code || err.message));
    }
    if (!stopped) { timer = setTimeout(tick, delay); timer.unref?.(); }
  };
  tick();
  return { stop() { stopped = true; clearTimeout(timer); } };
}

module.exports = { enqueueEvent, publishPending, startOutboxPublisher };
