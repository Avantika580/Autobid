// Concurrency correctness against a real MySQL database.
//   TEST_DB_NAME=autobid_test DB_USER=... DB_PASSWORD=... npm run test:integration
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { skip, openTestDb, startApp, addUser, addCar, cleanup, Client } = require("../helpers/db");

const tag = "rc" + Date.now().toString(36);
const INC = 10000;
const N = Number(process.env.CONCURRENT_BIDS) || 20;
let pool, app, sellerId;
const buyers = []; // { id, client }

before(async () => {
  if (skip) return;
  pool = await openTestDb();
  app = await startApp(pool);
  sellerId = await addUser(pool, tag + "_seller", "seller");
  for (let i = 0; i < N; i++) {
    const name = `${tag}_b${i}`;
    const id = await addUser(pool, name, "buyer");
    buyers.push({ id, client: await new Client(app.base).login(name, "buyer") });
  }
});
after(async () => {
  if (skip) return;
  await cleanup(pool, tag);
  await app.close();
  await pool.end();
});

const bid = (b, carId, amount) => b.client.req("/api/bid", { method: "POST", json: { carId, amount } });
const ledger = async (carId) => (await pool.query("SELECT id, buyer_id, amount FROM bids WHERE car_id = ? ORDER BY id", [carId]))[0];

test(`${N} simultaneous bids at different amounts: ledger is strictly increasing and the top bid always wins`, { skip }, async () => {
  const start = 100000;
  const carId = await addCar(pool, { tag, sellerId, price: start });
  // amounts start+INC*k for k=1..N, fired all at once in shuffled order
  const amounts = buyers.map((_, i) => start + INC * (i + 1)).sort(() => Math.random() - 0.5);
  const results = await Promise.all(amounts.map((amt, i) => bid(buyers[i], carId, amt).then((r) => ({ amt, status: r.status }))));

  const accepted = results.filter((r) => r.status === 200).map((r) => r.amt);
  assert.ok(results.every((r) => r.status === 200 || r.status === 409), "only accepted (200) or too-low (409), never 5xx: " + JSON.stringify(results.map((r) => r.status)));
  assert.ok(accepted.length >= 1);
  assert.ok(accepted.includes(start + INC * N), "the highest bid can never be rejected");

  // The invariant that proves serialisation: in insertion order each bid beats the previous by >= INC.
  const rows = await ledger(carId);
  assert.equal(rows.length, accepted.length, "every 200 is in the DB and nothing else is");
  for (let i = 0; i < rows.length; i++) {
    const floor = i === 0 ? start : Number(rows[i - 1].amount);
    assert.ok(Number(rows[i].amount) >= floor + INC, `bid #${i} (${rows[i].amount}) must beat ${floor} by ${INC}`);
  }
  assert.equal(Number(rows.at(-1).amount), start + INC * N);
  console.log(`  ${N} concurrent bids -> ${accepted.length} accepted, ${N - accepted.length} rejected; ledger strictly increasing`);
});

test("bids on different cars run in parallel and do not block each other", { skip }, async () => {
  const cars = await Promise.all([1, 2, 3, 4, 5].map(() => addCar(pool, { tag, sellerId, price: 50000 })));
  const results = await Promise.all(cars.map((carId, i) => bid(buyers[i], carId, 60000)));
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200]);
  for (const carId of cars) assert.equal((await ledger(carId)).length, 1);
});

test("bids racing the auction closer: no bid is lost, winner is always the top bidder", { skip }, async () => {
  const carId = await addCar(pool, { tag, sellerId, price: 100000, endsInMs: 1500 }); // DATETIME has 1-second resolution, so keep a real window before the deadline
  let amount = 100000;
  let stop = false;
  const bidder = async (b) => {
    while (!stop) {
      amount += INC; // racy on purpose: many bidders try nearby amounts
      await bid(b, carId, amount);
    }
  };
  const bidders = buyers.slice(0, 8).map(bidder);
  const closer = (async () => { while (!stop) { await app.runCloser(); await new Promise((r) => setTimeout(r, 30)); } })();

  await new Promise((r) => setTimeout(r, 2800)); // auction ends at ~+1.5s; keep hammering well past it
  stop = true;
  await Promise.all([...bidders, closer]);
  await app.runCloser();

  const [[car]] = await pool.query("SELECT status, is_live, winner_id FROM cars WHERE id = ?", [carId]);
  const rows = await ledger(carId);
  assert.equal(car.status, "closed");
  assert.equal(car.is_live, 0);
  assert.ok(rows.length >= 1, "at least the early bids were accepted");
  const top = rows.reduce((a, b) => (Number(b.amount) > Number(a.amount) ? b : a));
  assert.equal(car.winner_id, top.buyer_id, "winner is the highest bidder in the final ledger");
  for (let i = 1; i < rows.length; i++) assert.ok(Number(rows[i].amount) >= Number(rows[i - 1].amount) + INC);
  console.log(`  ${rows.length} bids accepted around the deadline; winner matches top bid`);
});

test("two closers running at once (e.g. two app instances) close each auction exactly once", { skip }, async () => {
  const { closeExpiredAuctions } = require("../../lib/closeAuctions");
  const cars = await Promise.all([1, 2, 3, 4, 5, 6].map(() => addCar(pool, { tag, sellerId, price: 100000, endsInMs: -5000 })));
  for (const [i, carId] of cars.entries()) {
    await pool.query("INSERT INTO bids (car_id, buyer_id, username, amount) VALUES (?, ?, ?, ?)", [carId, buyers[i].id, `${tag}_b${i}`, 150000]);
  }
  const [a, b] = await Promise.all([closeExpiredAuctions(pool), closeExpiredAuctions(pool)]);
  const mine = [...a, ...b].filter((c) => cars.includes(c.carId));
  assert.equal(mine.length, cars.length, "each car reported closed exactly once across both closers");
  assert.equal(new Set(mine.map((c) => c.carId)).size, cars.length, "no car closed twice");
  for (const [i, carId] of cars.entries()) {
    const [[row]] = await pool.query("SELECT status, winner_id FROM cars WHERE id = ?", [carId]);
    assert.deepEqual({ ...row }, { status: "closed", winner_id: buyers[i].id });
  }
});
