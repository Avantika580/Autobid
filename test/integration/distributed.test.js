// Distributed mode: 3 app servers + workers sharing ONE MySQL and ONE RabbitMQ.
//   TEST_DB_NAME=autobid_test RABBITMQ_URL=amqp://guest:guest@127.0.0.1:5672 DB_USER=... DB_PASSWORD=... npm run test:integration
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const { io: connect } = require("socket.io-client");
const { skip: dbSkip, openTestDb, addUser, addCar, cleanup, Client } = require("../helpers/db");
const { RABBITMQ_URL, startInstance, startWorker, waitFor, sleep, dbOpts } = require("../helpers/cluster");
const { migrate } = require("../../lib/migrate");
const { Bus } = require("../../lib/bus");

const skip = dbSkip || (!RABBITMQ_URL && "set RABBITMQ_URL to run the distributed tests");
const tag = "ds" + Date.now().toString(36);
const INC = 10000;
let pool, nodes = [], workers = [], sellerId, buyers = [];

const bid = (c, carId, amount) => c.req("/api/bid", { method: "POST", json: { carId, amount } });
const count = async (sql, p = []) => Number((await pool.query(sql, p))[0][0].n);
const ledger = async (carId) => (await pool.query("SELECT amount FROM bids WHERE car_id = ? ORDER BY id", [carId]))[0];

before(async () => {
  if (skip) return;
  pool = await openTestDb();
  nodes = await Promise.all(["A", "B", "C"].map((n) => startInstance(tag + n)));
  workers = [await startWorker(tag + "w1"), await startWorker(tag + "w2")]; // two competing workers
  sellerId = await addUser(pool, tag + "_seller", "seller");
  for (let i = 0; i < 12; i++) {
    const name = `${tag}_b${i}`, id = await addUser(pool, name, "buyer");
    buyers.push({ id, name, home: nodes[i % 3], client: await new Client(nodes[i % 3].base).login(name, "buyer") });
  }
});
after(async () => {
  if (skip) return;
  for (const w of workers) await w.close();
  for (const n of nodes) await n.close();
  await pool.query("DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE username LIKE ?)", [tag + "%"]);
  await cleanup(pool, tag);
  await pool.end();
});

test("a login on one server is valid on the others (sessions live in MySQL) and each server identifies itself", { skip }, async () => {
  const b = buyers[0], cookie = b.client.cookie;
  const seen = new Set();
  for (const n of nodes) {
    const c = new Client(n.base); c.cookie = cookie;
    const r = await c.req("/session-info");
    assert.equal(r.json.username, b.name, `session works on server ${n.id}`);
    seen.add((await fetch(n.base + "/healthz")).headers.get("x-served-by"));
  }
  assert.equal(seen.size, 3, "each server reports its own X-Served-By id");
});

test("a bid placed on server C reaches watchers connected to A, B and C exactly once", { skip }, async () => {
  const carId = await addCar(pool, { tag, sellerId, price: 100000 });
  const watchers = nodes.map((n) => { const s = connect(n.base, { transports: ["websocket"] }); s.got = []; s.on("bidUpdate", (e) => s.got.push(e)); return s; });
  await Promise.all(watchers.map((s) => new Promise((r) => s.on("connect", r))));
  watchers.forEach((s) => s.emit("joinRoom", carId));
  await sleep(300);
  const bidderOnC = buyers.find((b) => b.home === nodes[2]);
  assert.equal((await bid(bidderOnC.client, carId, 110000)).status, 200);
  await waitFor(() => watchers.every((s) => s.got.length >= 1));
  await sleep(400); // a duplicate would show up by now
  assert.deepEqual(watchers.map((s) => s.got.length), [1, 1, 1]);
  assert.equal(watchers[0].got[0].amount, 110000);
  watchers.forEach((s) => s.close());
});

test("12 simultaneous bids spread over 3 servers stay consistent (row lock in the shared DB)", { skip }, async () => {
  const start = 100000, carId = await addCar(pool, { tag, sellerId, price: start });
  const amounts = buyers.map((_, i) => start + INC * (i + 1)).sort(() => Math.random() - 0.5);
  const res = await Promise.all(buyers.map((b, i) => bid(b.client, carId, amounts[i])));
  assert.ok(res.every((r) => r.status === 200 || r.status === 409), JSON.stringify(res.map((r) => r.status)));
  const rows = await ledger(carId);
  assert.ok(rows.length >= 1);
  rows.forEach((r, i) => assert.ok(Number(r.amount) >= (i ? Number(rows[i - 1].amount) : start) + INC, `bid #${i} beats its predecessor`));
  assert.equal(Number(rows.at(-1).amount), start + INC * 12, "the highest bid always wins");
});

test("outbid notifications: created once even with two competing workers; readable from any server", { skip }, async () => {
  const carId = await addCar(pool, { tag, sellerId, price: 50000 });
  const [x, y] = [buyers[0], buyers[1]];
  assert.equal((await bid(x.client, carId, 60000)).status, 200);          // x bids via server A
  assert.equal((await bid(y.client, carId, 70000)).status, 200);          // y outbids via server B
  await waitFor(async () => (await count("SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND car_id = ?", [x.id, carId])) >= 1);
  await sleep(700);                                                        // a duplicate from the 2nd worker would land by now
  assert.equal(await count("SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND car_id = ? AND type = 'outbid'", [x.id, carId]), 1);
  assert.equal(await count("SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND car_id = ?", [y.id, carId]), 0, "the new top bidder is not notified");

  const onC = new Client(nodes[2].base); onC.cookie = x.client.cookie;    // x's session was created on A
  const list = (await onC.req("/notifications")).json;
  assert.ok(list.unread >= 1);
  assert.match(list.items.find((n) => n.car_id === carId).message, /outbid/);
  await onC.req("/notifications/read", { method: "POST", json: {} });
  assert.equal((await onC.req("/notifications")).json.unread, 0);
  assert.equal((await new Client(nodes[0].base).req("/notifications")).status, 401);
});

test("three servers closing at the same moment close each auction exactly once and notify once", { skip }, async () => {
  const cars = await Promise.all([1, 2, 3, 4, 5, 6].map(() => addCar(pool, { tag, sellerId, price: 100000, endsInMs: -5000 })));
  for (const [i, carId] of cars.entries()) {
    await pool.query("INSERT INTO bids (car_id, buyer_id, username, amount) VALUES (?, ?, ?, 150000)", [carId, buyers[i].id, buyers[i].name]);
  }
  const results = await Promise.all(nodes.map((n) => n.runCloser()));
  const mine = results.flat().filter((c) => cars.includes(c.carId));
  assert.equal(mine.length, cars.length, "every car reported closed once in total");
  assert.equal(new Set(mine.map((c) => c.carId)).size, cars.length, "none closed twice");
  await waitFor(async () => (await count("SELECT COUNT(*) n FROM notifications WHERE type = 'won' AND car_id IN (?)", [cars])) === 6);
  await sleep(500);
  assert.equal(await count("SELECT COUNT(*) n FROM notifications WHERE type = 'won' AND car_id IN (?)", [cars]), 6);
  assert.equal(await count("SELECT COUNT(*) n FROM notifications WHERE type = 'sold' AND car_id IN (?) AND user_id = ?", [cars, sellerId]), 6);
});

test("a redelivered message never notifies twice (idempotent consumer)", { skip }, async () => {
  const carId = await addCar(pool, { tag, sellerId, price: 50000 });
  const evt = { eventId: "11111111-2222-3333-4444-" + String(Date.now()).padStart(12, "0").slice(-12), type: "bid.placed",
    payload: { carId, amount: 70000, bidderId: buyers[3].id, previousBidderId: buyers[2].id, brand: tag, model: "m" } };
  const pub = new Bus({ url: RABBITMQ_URL, instanceId: tag + "pub", log: { log() {}, warn() {}, error() {} } });
  await pub.start();
  await pub.publishDomain("bid.placed", evt, evt.eventId);
  await pub.publishDomain("bid.placed", evt, evt.eventId); // same event delivered again
  await waitFor(async () => (await count("SELECT COUNT(*) n FROM notifications WHERE event_id = ?", [evt.eventId])) >= 1);
  await sleep(600);
  assert.equal(await count("SELECT COUNT(*) n FROM notifications WHERE event_id = ?", [evt.eventId]), 1);
  await pub.close();
});

test("bids keep working with NO broker; events wait in the outbox and are delivered once a worker is back", { skip }, async () => {
  for (const w of workers.splice(0)) await w.close();                       // no publisher/consumer running
  const lonely = await startInstance(tag + "D", { url: "amqp://guest:guest@127.0.0.1:1" }); // broker unreachable
  try {
    const carId = await addCar(pool, { tag, sellerId, price: 50000 });
    const p = new Client(lonely.base), q = new Client(lonely.base);
    await p.login(buyers[4].name, "buyer"); await q.login(buyers[5].name, "buyer");
    assert.equal((await bid(p, carId, 60000)).status, 200);
    assert.equal((await bid(q, carId, 70000)).status, 200, "outbidding still works without RabbitMQ");
    const [[row]] = await pool.query("SELECT COUNT(*) n FROM outbox WHERE published_at IS NULL AND JSON_EXTRACT(payload, '$.carId') = ?", [carId]);
    assert.equal(Number(row.n), 1, "the outbid event is safely stored in the outbox");
    assert.equal(await count("SELECT COUNT(*) n FROM notifications WHERE car_id = ?", [carId]), 0);

    workers.push(await startWorker(tag + "w3"));                            // a worker comes back
    await waitFor(async () => (await count("SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND car_id = ?", [buyers[4].id, carId])) === 1);
    assert.equal(await count("SELECT COUNT(*) n FROM outbox WHERE published_at IS NULL AND JSON_EXTRACT(payload, '$.carId') = ?", [carId]), 0);
  } finally { await lonely.close(); }
});

test("a worker whose broker connection drops reconnects and keeps delivering", { skip }, async () => {
  const w = workers[0];
  await w.bus.conn.close();                                                  // simulate a network failure / broker restart
  const carId = await addCar(pool, { tag, sellerId, price: 50000 });
  assert.equal((await bid(buyers[6].client, carId, 60000)).status, 200);
  assert.equal((await bid(buyers[7].client, carId, 70000)).status, 200);
  await waitFor(async () => (await count("SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND car_id = ?", [buyers[6].id, carId])) === 1, { timeout: 15000 });
});

test("login rate limiting is shared: attempts on different servers add up", { skip }, async () => {
  await pool.query("DELETE FROM rate_limits");
  const [e, f] = await Promise.all([startInstance(tag + "E", { rateMax: 3 }), startInstance(tag + "F", { rateMax: 3 })]);
  try {
    const bad = (n) => new Client(n.base).req("/login", { method: "POST", form: { username: "nobody", password: "x", role: "buyer" } });
    const codes = [(await bad(e)).status, (await bad(f)).status, (await bad(e)).status, (await bad(f)).status];
    assert.deepEqual(codes, [302, 302, 302, 429], "the 4th attempt is blocked even though neither server saw more than 2");
  } finally { await e.close(); await f.close(); await pool.query("DELETE FROM rate_limits"); }
});

test("replicas starting together apply migrations exactly once (no errors, no duplicates)", { skip }, async () => {
  const name = "autobid_mig_test";
  const root = await mysql.createConnection({ host: dbOpts().host, port: dbOpts().port, user: dbOpts().user, password: dbOpts().password });
  const pools = [];
  let created = false;
  try {
    await root.query(`DROP DATABASE IF EXISTS ${name}`);
    await root.query(`CREATE DATABASE ${name}`);
    created = true;
    for (let i = 0; i < 4; i++) pools.push(mysql.createPool({ ...dbOpts(), database: name, connectionLimit: 3 }));
    const results = await Promise.allSettled(pools.map((p) => migrate(p, { log() {} })));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    const ran = results.map((result) => result.value);
    assert.equal(ran.flat().length, 5, "000 + 001..004 applied once in total, across 4 concurrent runners");
    const [m] = await pools[0].query("SELECT name FROM schema_migrations");
    assert.equal(m.length, 5);
  } finally {
    try {
      const closed = await Promise.allSettled(pools.map((p) => p.end()));
      if (created) await root.query(`DROP DATABASE ${name}`);
      for (const result of closed) if (result.status === "rejected") throw result.reason;
    } finally {
      await root.end();
    }
  }
});
