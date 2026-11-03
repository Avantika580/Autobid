// Usage: npm run seed:demo        (loads sample users, cars and bids; safe to re-run)
//
// The demo accounts share a well-known password, so this refuses to run when
// NODE_ENV=production unless you explicitly set ALLOW_DEMO_SEED=true.
const path = require("path");
const mysql = require("mysql2/promise");
const { loadDbConfig } = require("../config");
const { seedDemo } = require("../lib/demoData");

(async () => {
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_DEMO_SEED !== "true") {
    console.error("Refusing to seed demo data with NODE_ENV=production (set ALLOW_DEMO_SEED=true to override).");
    process.exit(1);
  }
  const password = process.env.DEMO_PASSWORD || "demo1234";
  const uploadDir = process.env.UPLOAD_DIR || path.join(__dirname, "..", "public", "uploads");
  const pool = mysql.createPool({ ...loadDbConfig(), connectionLimit: 2 });
  try {
    const r = await seedDemo(pool, { password, uploadDir });
    console.log(`✅ Demo data loaded: ${r.users} users, ${r.cars} cars, ${r.bids} bids.`);
    console.log(`   Log in with any of: ${r.accounts.join(", ")}`);
    console.log(`   Password: ${password}   (demo only — do not use on a public server)`);
  } finally {
    await pool.end();
  }
})().catch((e) => { console.error("❌", e.message); process.exit(1); });
