// Measures what migrations/001_indexes.sql actually buys, on synthetic data.
//
//   DB_HOST=... DB_USER=... DB_PASSWORD=... npm run benchmark
//
// It creates a scratch database `autobid_bench` (never touches your real one),
// loads ~300k bids, then for each query records EXPLAIN (access type, key, rows
// examined) and average latency BEFORE and AFTER the index migration.
const mysql = require("mysql2/promise");
const fs = require("fs");
const path = require("path");
const { loadDbConfig } = require("../config");
const { splitStatements } = require("../lib/migrate");

const BENCH_DB = process.env.BENCH_DB || "autobid_bench";
const USERS = 200, CARS = 3000, BIDS = Number(process.env.BENCH_BIDS) || 300000, RUNS = 200;
const root = path.join(__dirname, "..");

async function runFile(conn, file) {
  for (const stmt of splitStatements(fs.readFileSync(path.join(root, file), "utf8"))) await conn.query(stmt);
}
const rnd = (n) => 1 + Math.floor(Math.random() * n);

async function measure(conn, label, sql, paramFn) {
  const [plan] = await conn.query("EXPLAIN " + sql, paramFn());
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < RUNS; i++) await conn.query(sql, paramFn());
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / RUNS;
  const p = plan[0];
  return { label, type: p.type, key: p.key || "(none)", rows: p.rows, ms: ms.toFixed(3) };
}

(async () => {
  if (!/_bench$/.test(BENCH_DB)) throw new Error("BENCH_DB must end in _bench");
  const db = loadDbConfig();
  const admin = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password });
  await admin.query(`DROP DATABASE IF EXISTS \`${BENCH_DB}\``);
  await admin.query(`CREATE DATABASE \`${BENCH_DB}\``);
  await admin.end();
  const conn = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password, database: BENCH_DB });

  await runFile(conn, "db/schema.sql"); // tables only: no secondary indexes yet
  console.log(`Seeding ${USERS} users, ${CARS} cars, ${BIDS} bids ...`);
  await conn.query("INSERT INTO showrooms (name, location) VALUES ('bench', 'x')");
  await conn.query("INSERT INTO users (username, password, role) VALUES " + Array.from({ length: USERS }, (_, i) => `('u${i}','x','${i === 0 ? "seller" : "buyer"}')`).join(","));
  const now = Date.now();
  const carRows = Array.from({ length: CARS }, (_, i) => {
    const st = i % 10 === 0 ? "approved" : i % 10 === 1 ? "pending" : "closed"; // ~10% live
    return `('b','m',2020,100000,'d',1,'${st}','',1,'${new Date(now + (i % 2 ? 1 : -1) * 86400000 * (1 + i % 5)).toISOString().slice(0, 19).replace("T", " ")}',${st === "approved" ? 1 : 0})`;
  });
  await conn.query("INSERT INTO cars (brand,model,year,price,description,seller_id,status,images,showroom_id,auction_end,is_live) VALUES " + carRows.join(","));
  for (let off = 0; off < BIDS; off += 5000) {
    const batch = [];
    for (let i = 0; i < Math.min(5000, BIDS - off); i++) batch.push(`(${rnd(CARS)},${1 + rnd(USERS - 1)},'u',${100000 + rnd(900000)})`);
    await conn.query("INSERT INTO bids (car_id,buyer_id,username,amount) VALUES " + batch.join(","));
  }
  await conn.query("ANALYZE TABLE bids, cars");

  const queries = [
    ["Highest bid for a car (runs on every bid)", "SELECT MAX(amount) FROM bids WHERE car_id = ?", () => [rnd(CARS)]],
    ["Bid history for a car page", "SELECT username, amount, time FROM bids WHERE car_id = ? ORDER BY amount DESC, id DESC", () => [rnd(CARS)]],
    ["Buyer dashboard: my bids per car", "SELECT car_id, MAX(amount) FROM bids WHERE buyer_id = ? GROUP BY car_id", () => [1 + rnd(USERS - 1)]],
    ["Auction closer: due auctions", "SELECT id FROM cars WHERE status = 'approved' AND auction_end <= ?", () => [new Date()]],
    ["Cars of one showroom", "SELECT id FROM cars WHERE showroom_id = ?", () => [1]],
  ];
  const before = [];
  for (const [l, s, p] of queries) before.push(await measure(conn, l, s, p));
  await runFile(conn, "migrations/001_indexes.sql");
  await conn.query("ANALYZE TABLE bids, cars");
  const after = [];
  for (const [l, s, p] of queries) after.push(await measure(conn, l, s, p));

  console.log(`\n${BIDS} bids, ${CARS} cars, avg of ${RUNS} runs each\n`);
  console.log("| Query | Before: access / key / rows / ms | After: access / key / rows / ms |\n|---|---|---|");
  before.forEach((b, i) => {
    const a = after[i];
    console.log(`| ${b.label} | ${b.type} / ${b.key} / ${b.rows} / ${b.ms} | ${a.type} / ${a.key} / ${a.rows} / ${a.ms} |`);
  });
  const [[v]] = await conn.query("SELECT VERSION() AS v");
  console.log(`\nServer: ${v.v}`);
  await conn.query("SELECT 1");
  await conn.end();
  const drop = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password });
  await drop.query(`DROP DATABASE \`${BENCH_DB}\``); await drop.end();
})().catch((e) => { console.error("❌", e.message); process.exit(1); });
