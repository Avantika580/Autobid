// Real-database test. Needs a throwaway MySQL database (schema is applied automatically):
//   TEST_DB_NAME=autobid_test DB_USER=... DB_PASSWORD=... DB_HOST=... npm run test:integration
// It inserts and deletes its own rows; NEVER point it at your real database.
const test = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");
const { createApp } = require("../../app");
const { closeExpiredAuctions } = require("../../lib/closeAuctions");
const { migrate } = require("../../lib/migrate");
const { ensureTestDb } = require("../helpers/db");

const skip = !process.env.TEST_DB_NAME && "set TEST_DB_NAME to run integration tests";
const N = Number(process.env.CONCURRENT_BIDS) || 20;

test("concurrent identical bids: exactly one wins and DB stays consistent", { skip }, async (t) => {
  await ensureTestDb(); // creates the *_test database if missing; refuses non-test names
  const dbCfg = {
    host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.TEST_DB_NAME,
  };
  const pool = mysql.createPool({ ...dbCfg, connectionLimit: 25 });
  await migrate(pool, { log() {} }); // schema + migrations (idempotent)
  const { server, io } = createApp({
    pool,
    config: { sessionSecret: "x".repeat(40), cookieSecure: false, trustProxy: false, loginRateLimitMax: 100000 },
  });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tag = "it" + Date.now();
  const hash = bcrypt.hashSync("password123", 4);

  t.after(async () => {
    await pool.query("DELETE FROM bids WHERE username LIKE ?", [tag + "%"]);
    await pool.query("DELETE FROM cars WHERE brand = ?", [tag]);
    await pool.query("DELETE FROM showrooms WHERE name = ?", [tag]);
    await pool.query("DELETE FROM users WHERE username LIKE ?", [tag + "%"]);
    io.close(); server.close(); await pool.end();
  });

  const [s] = await pool.query("INSERT INTO users (username,password,role) VALUES (?,?, 'seller')", [tag + "_seller", hash]);
  const [room] = await pool.query("INSERT INTO showrooms (name,location) VALUES (?, 'Pune')", [tag]);
  const [car] = await pool.query(
    `INSERT INTO cars (brand,model,year,price,description,seller_id,status,images,showroom_id,auction_end,is_live)
     VALUES (?, 'm', 2022, 100000, 'd', ?, 'approved', '', ?, DATE_ADD(NOW(), INTERVAL 1 HOUR), TRUE)`,
    [tag, s.insertId, room.insertId]);

  // N distinct buyers, each with their own real session.
  const cookies = [];
  for (let i = 0; i < N; i++) {
    const name = `${tag}_b${i}`;
    await pool.query("INSERT INTO users (username,password,role) VALUES (?,?, 'buyer')", [name, hash]);
    const r = await fetch(base + "/login", {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: name, password: "password123", role: "buyer" }),
    });
    cookies.push(r.headers.get("set-cookie").split(";")[0]);
  }

  const amount = 110000;
  const t0 = process.hrtime.bigint();
  const results = await Promise.all(cookies.map((Cookie) =>
    fetch(base + "/api/bid", { method: "POST", headers: { "Content-Type": "application/json", Cookie },
      body: JSON.stringify({ carId: car.insertId, amount }) }).then((r) => r.status)));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`  ${N} simultaneous identical bids finished in ${ms.toFixed(0)} ms; statuses:`,
    results.reduce((a, c) => ((a[c] = (a[c] || 0) + 1), a), {}));

  assert.equal(results.filter((c) => c === 200).length, 1, "exactly one bid accepted");
  assert.equal(results.filter((c) => c === 409).length, N - 1, "all others rejected as too low");
  const [[row]] = await pool.query("SELECT COUNT(*) AS n, MAX(amount) AS hi FROM bids WHERE car_id = ?", [car.insertId]);
  assert.equal(Number(row.n), 1);
  assert.equal(Number(row.hi), amount);

  // Auction closing records the winner.
  await pool.query("UPDATE cars SET auction_end = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?", [car.insertId]);
  await closeExpiredAuctions(pool);
  const [[closed]] = await pool.query("SELECT status, is_live, winner_id FROM cars WHERE id = ?", [car.insertId]);
  assert.equal(closed.status, "closed");
  assert.ok(closed.winner_id, "winner recorded");
});
