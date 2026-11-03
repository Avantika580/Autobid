const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { skip, openTestDb } = require("../helpers/db");
const { MySQLSessionStore } = require("../../lib/mysqlSessionStore");

let pool, store;
const p = (fn) => new Promise((res, rej) => fn((err, v) => (err ? rej(err) : res(v))));
const sid = () => "t_" + Math.random().toString(36).slice(2);

before(async () => { if (skip) return; pool = await openTestDb(); store = new MySQLSessionStore(pool); });
after(async () => { if (skip) return; await pool.query("DELETE FROM sessions WHERE sid LIKE 't\\_%'"); store.close(); await pool.end(); });

test("set -> get round-trips session data; unknown sid returns null", { skip }, async () => {
  const id = sid();
  await p((cb) => store.set(id, { user: { id: 7, role: "buyer" }, cookie: { expires: new Date(Date.now() + 60000) } }, cb));
  assert.equal((await p((cb) => store.get(id, cb))).user.id, 7);
  assert.equal(await p((cb) => store.get("nope", cb)), null);
});

test("set twice overwrites (upsert); destroy removes", { skip }, async () => {
  const id = sid();
  await p((cb) => store.set(id, { v: 1, cookie: {} }, cb));
  await p((cb) => store.set(id, { v: 2, cookie: {} }, cb));
  assert.equal((await p((cb) => store.get(id, cb))).v, 2);
  await p((cb) => store.destroy(id, cb));
  assert.equal(await p((cb) => store.get(id, cb)), null);
});

test("expired sessions are not returned and are pruned; touch extends life", { skip }, async () => {
  const dead = sid(), alive = sid();
  await p((cb) => store.set(dead, { v: 1, cookie: { expires: new Date(Date.now() - 1000) } }, cb));
  assert.equal(await p((cb) => store.get(dead, cb)), null);
  await p((cb) => store.set(alive, { v: 1, cookie: { expires: new Date(Date.now() + 1000) } }, cb));
  await p((cb) => store.touch(alive, { cookie: { expires: new Date(Date.now() + 600000) } }, cb));
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal((await p((cb) => store.get(alive, cb))).v, 1, "touched session outlived its original expiry");
  await store.prune();
  const [rows] = await pool.query("SELECT sid FROM sessions WHERE sid = ?", [dead]);
  assert.equal(rows.length, 0);
});

test("a corrupt data row is treated as 'no session', not a crash", { skip }, async () => {
  const id = sid();
  await pool.query("INSERT INTO sessions (sid, expires, data) VALUES (?, ?, 'not json{')", [id, new Date(Date.now() + 60000)]);
  assert.equal(await p((cb) => store.get(id, cb)), null);
});
