// Usage: npm run migrate     (uses DB_* from .env / environment)
// Retries for ~30s so it also works as a container start step while MySQL boots.
const mysql = require("mysql2/promise");
const { loadDbConfig } = require("../config");
const { migrate } = require("../lib/migrate");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Only "server not reachable yet" errors are worth retrying. Wrong password or
// missing privileges will never fix themselves, so those fail immediately.
const NOT_READY = new Set(["ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "PROTOCOL_CONNECTION_LOST", "ER_CON_COUNT_ERROR"]);

async function waitForDb(pool, attempts = 15, delayMs = 2000) {
  for (let i = 1; ; i++) {
    try { (await pool.getConnection()).release(); return; }
    catch (err) {
      if (!NOT_READY.has(err.code) || i >= attempts) throw err;
      console.error(`Database not ready (${err.code || err.message}), retry ${i}/${attempts - 1}...`);
      await sleep(delayMs);
    }
  }
}

(async () => {
  const pool = mysql.createPool({ ...loadDbConfig(), connectionLimit: 2 });
  try {
    await waitForDb(pool);
    await migrate(pool);
  } finally {
    await pool.end();
  }
})().catch((err) => {
  console.error("❌", err.message);
  process.exit(1);
});
