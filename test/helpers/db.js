// Real-database test support. Set TEST_DB_NAME (must end in "_test") plus
// DB_HOST / DB_USER / DB_PASSWORD. The schema + migrations are applied for you
// (idempotently), and each test file cleans up only the rows it created.
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { migrate } = require("../../lib/migrate");
const { createApp } = require("../../app");
const { loadConfig } = require("../../config");

const skip = !process.env.TEST_DB_NAME && "set TEST_DB_NAME (e.g. autobid_test) to run integration tests";

// Creates the test database if it doesn't exist yet (needs CREATE privilege on it).
async function ensureTestDb() {
  const name = process.env.TEST_DB_NAME;
  if (!/_test$/.test(name)) throw new Error(`TEST_DB_NAME must end in "_test" (got "${name}") so a real database can't be touched`);
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
  });
  try { await conn.query(`CREATE DATABASE IF NOT EXISTS \`${name}\``); } finally { await conn.end(); }
  return name;
}

async function openTestDb() {
  const name = await ensureTestDb();
  const pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost", port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: name, connectionLimit: 30,
  });
  await migrate(pool, { log() {} });
  return pool;
}

async function startApp(pool) {
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "autobid-up-"));
  const config = { ...loadConfig({ NODE_ENV: "test", LOGIN_RATE_LIMIT_MAX: "100000" }), uploadDir };
  const ctx = createApp({ pool, config });
  await new Promise((r) => ctx.server.listen(0, r));
  return {
    ...ctx, uploadDir,
    base: `http://127.0.0.1:${ctx.server.address().port}`,
    async close() {
      await new Promise((r) => { ctx.io.close(); ctx.server.close(r); });
      fs.rmSync(uploadDir, { recursive: true, force: true });
    },
  };
}

const PASSWORD = "password123";
const HASH = bcrypt.hashSync(PASSWORD, 4); // low cost: tests only

async function addUser(pool, username, role) {
  const [r] = await pool.query("INSERT INTO users (username, password, role) VALUES (?, ?, ?)", [username, HASH, role]);
  return r.insertId;
}

async function addCar(pool, { tag, sellerId, price = 100000, status = "approved", isLive = true, endsInMs = 3600_000 }) {
  const [room] = await pool.query(
    "INSERT INTO showrooms (name, location) VALUES (?, 'Pune') ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)", [tag]);
  const [car] = await pool.query(
    `INSERT INTO cars (brand, model, year, price, description, seller_id, status, images, showroom_id, auction_end, is_live)
     VALUES (?, 'm', 2022, ?, 'd', ?, ?, '', ?, ?, ?)`,
    [tag, price, sellerId, status, room.insertId, new Date(Date.now() + endsInMs), isLive]);
  return car.insertId;
}

// Removes everything a test file created (users/cars/showrooms/bids all carry `tag`).
async function cleanup(pool, tag) {
  await pool.query("DELETE FROM bids WHERE username LIKE ?", [tag + "%"]);
  await pool.query("DELETE FROM cars WHERE brand = ? OR showroom_id IN (SELECT id FROM showrooms WHERE name LIKE ?)", [tag, tag + "%"]);
  await pool.query("DELETE FROM showrooms WHERE name LIKE ?", [tag + "%"]);
  await pool.query("DELETE FROM users WHERE username LIKE ?", [tag + "%"]);
}

/** Minimal HTTP client that keeps the session cookie between calls. */
class Client {
  constructor(base) { this.base = base; this.cookie = ""; }
  async req(url, { method = "GET", json, form, formData, headers = {} } = {}) {
    const h = { ...headers };
    let body;
    if (json !== undefined) { h["Content-Type"] = "application/json"; body = JSON.stringify(json); }
    if (form) { h["Content-Type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(form).toString(); }
    if (formData) body = formData;
    if (this.cookie) h.Cookie = this.cookie;
    const res = await fetch(this.base + url, { method, headers: h, body, redirect: "manual" });
    for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith("autobid.sid=")) this.cookie = c.split(";")[0];
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: res.status, json: data, text, location: res.headers.get("location") };
  }
  async login(username, role) {
    const r = await this.req("/login", { method: "POST", form: { username, password: PASSWORD, role } });
    if (r.status !== 302 || /error/.test(r.location)) throw new Error("login failed for " + username);
    return this;
  }
}

// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
function carForm(tag, extra = {}, { bytes = PNG, type = "image/png", name = "car.png", count = 1 } = {}) {
  const fd = new FormData();
  const f = { showroom_name: tag + "_room", location: "Pune", brand: tag, model: "Nexon", year: "2022", price: "800000",
              description: "nice car", fuel_type: "Petrol", km_driven: "25000", inspection: "8", insurance: "2027-01-31", ...extra };
  for (const [k, v] of Object.entries(f)) if (v !== undefined) fd.append(k, v);
  for (let i = 0; i < count; i++) fd.append("images", new Blob([bytes], { type }), name);
  return fd;
}

module.exports = { skip, ensureTestDb, openTestDb, startApp, addUser, addCar, cleanup, Client, carForm, PASSWORD, PNG };
