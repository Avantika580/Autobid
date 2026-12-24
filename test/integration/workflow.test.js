// End-to-end workflow against a real MySQL database:
// seller lists -> admin approves -> buyers bid -> auction closes -> winner & dashboards.
//   TEST_DB_NAME=autobid_test DB_USER=... DB_PASSWORD=... npm run test:integration
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { io: connect } = require("socket.io-client");
const { skip, openTestDb, startApp, addUser, addCar, cleanup, Client, carForm } = require("../helpers/db");

const tag = "wf" + Date.now().toString(36);
let pool, app, seller, admin, alice, bob, ids = {}, carId;

before(async () => {
  if (skip) return;
  pool = await openTestDb();
  app = await startApp(pool);
  ids.seller = await addUser(pool, tag + "_seller", "seller");
  ids.admin = await addUser(pool, tag + "_admin", "admin");
  ids.alice = await addUser(pool, tag + "_alice", "buyer");
  ids.bob = await addUser(pool, tag + "_bob", "buyer");
  seller = await new Client(app.base).login(tag + "_seller", "seller");
  admin = await new Client(app.base).login(tag + "_admin", "admin");
  alice = await new Client(app.base).login(tag + "_alice", "buyer");
  bob = await new Client(app.base).login(tag + "_bob", "buyer");
});
after(async () => {
  if (skip) return;
  await cleanup(pool, tag);
  await app.close();
  await pool.end();
});

test("dashboard pages are role-gated (buyer.html included)", { skip }, async () => {
  const anon = new Client(app.base);
  for (const page of ["/buyer.html", "/seller.html", "/admin.html"]) {
    const r = await anon.req(page, { headers: { Accept: "text/html" } });
    assert.equal(r.status, 302, page);
    assert.equal(r.location, "/login.html");
  }
  assert.equal((await seller.req("/buyer.html", { headers: { Accept: "text/html" } })).status, 302); // wrong role
  assert.equal((await alice.req("/buyer.html", { headers: { Accept: "text/html" } })).status, 200);
});

test("seller: invalid uploads and fields are rejected and leave no files behind", { skip }, async () => {
  const bad = [
    carForm(tag, {}, { bytes: Buffer.from("<script>alert(1)</script>"), type: "image/png" }), // fake image
    carForm(tag, {}, { bytes: Buffer.from("x"), type: "text/html", name: "x.html" }),         // wrong MIME
    carForm(tag, { inspection: "99" }),                                                        // bad extra field
    carForm(tag, { insurance: "not-a-date" }),
    carForm(tag, { price: "-1" }),
  ];
  for (const fd of bad) assert.equal((await seller.req("/add-car", { method: "POST", formData: fd })).status, 400);
  assert.deepEqual(fs.readdirSync(app.uploadDir), []);
  const [rows] = await pool.query("SELECT COUNT(*) AS n FROM cars WHERE brand = ?", [tag]);
  assert.equal(rows[0].n, 0);
});

test("seller: valid listing is created as pending and appears in My Listings", { skip }, async () => {
  const r = await seller.req("/add-car", { method: "POST", formData: carForm(tag) });
  assert.equal(r.status, 201);
  carId = r.json.carId;
  assert.equal(fs.readdirSync(app.uploadDir).length, 1);

  const mine = await seller.req("/seller/cars");
  const row = mine.json.find((c) => c.id === carId);
  assert.equal(row.status, "pending");
  assert.equal(row.bid_count, 0);

  // pending cars are not public
  assert.equal((await new Client(app.base).req(`/cars/${carId}`)).status, 404);
  assert.equal((await alice.req(`/cars/${carId}`)).status, 404);
  assert.equal((await seller.req(`/cars/${carId}`)).status, 200);
  assert.equal((await new Client(app.base).req(`/api/bids/${carId}`)).status, 404);
  assert.equal((await alice.req(`/api/bids/${carId}`)).status, 404);
  assert.equal((await seller.req(`/api/bids/${carId}`)).status, 200);
  assert.ok(!(await alice.req("/cars")).json.some((c) => c.id === carId));
});

test("seller: concurrent listings for one new showroom create exactly one showroom", { skip }, async () => {
  const name = tag + "_shared";
  const rs = await Promise.all([1, 2, 3, 4].map(() => seller.req("/add-car", { method: "POST", formData: carForm(tag, { showroom_name: name }) })));
  assert.ok(rs.every((r) => r.status === 201), JSON.stringify(rs.map((r) => r.status)));
  const [rows] = await pool.query("SELECT COUNT(*) AS n FROM showrooms WHERE name = ?", [name]);
  assert.equal(rows[0].n, 1);
});

test("admin: sees the pending car with seller and details, and non-admins cannot", { skip }, async () => {
  const list = await admin.req("/admin/cars?status=pending");
  const row = list.json.find((c) => c.id === carId);
  assert.equal(row.seller, tag + "_seller");
  assert.equal(row.extra_details.fuel_type, "Petrol");
  assert.equal(row.extra_details.km_driven, 25000);
  assert.equal((await admin.req("/admin/cars?status=bogus")).status, 400);
  assert.equal((await alice.req("/admin/cars")).status, 403);
  assert.equal((await new Client(app.base).req("/admin/stats")).status, 401);
  assert.equal((await seller.req("/admin/stats")).status, 403);
  const stats = (await admin.req("/admin/stats")).json;
  assert.ok(stats.cars.pending >= 1);
});

test("admin approves: car goes live and is public with parsed extra details", { skip }, async () => {
  // Simulate a listing that has waited more than three days for moderation.
  await pool.query("UPDATE cars SET auction_end = ? WHERE id = ?", [new Date(Date.now() - 86400000), carId]);
  const approvalTime = Date.now();
  assert.equal((await admin.req("/admin/approve-car", { method: "POST", json: { carId } })).status, 200);
  const pub = (await new Client(app.base).req("/cars")).json.find((c) => c.id === carId);
  assert.equal(pub.status, "approved");
  const duration = new Date(pub.auction_end).getTime() - approvalTime;
  assert.ok(Math.abs(duration - 3 * 86400000) < 5000, "approval grants a fresh three-day bidding window");
  assert.equal(typeof pub.extra_details, "object"); // not a raw JSON string
  assert.equal(pub.extra_details.inspection, 8);
  // cannot approve twice / re-open
  assert.equal((await admin.req("/admin/approve-car", { method: "POST", json: { carId } })).status, 404);
});

test("bidding: seller cannot bid; outbid and winning statuses are computed correctly", { skip }, async () => {
  assert.equal((await seller.req("/api/bid", { method: "POST", json: { carId, amount: 900000 } })).status, 403);
  const base = 800000;
  assert.equal((await alice.req("/api/bid", { method: "POST", json: { carId, amount: base + 10000 } })).status, 200);
  assert.equal((await bob.req("/api/bid", { method: "POST", json: { carId, amount: base + 20000 } })).status, 200);
  assert.equal((await alice.req("/api/bid", { method: "POST", json: { carId, amount: base + 20000 } })).status, 409); // not higher

  const a = (await alice.req("/buyer/history")).json.find((r) => r.car_id === carId);
  const b = (await bob.req("/buyer/history")).json.find((r) => r.car_id === carId);
  assert.equal(a.result, "outbid");
  assert.equal(b.result, "winning");
  assert.equal(Number(a.my_highest), base + 10000);
  assert.equal(Number(a.current_highest), base + 20000);
  assert.equal((await new Client(app.base).req("/buyer/history")).status, 401);
  assert.equal((await seller.req("/buyer/history")).status, 403);

  const sc = (await seller.req("/seller/cars")).json.find((c) => c.id === carId);
  assert.equal(sc.bid_count, 2);
  assert.equal(Number(sc.highest_bid), base + 20000);
});

test("socket: bidUpdate is broadcast only after commit; auctionClosed on close", { skip }, async () => {
  const sock = connect(app.base, { transports: ["websocket"] });
  const events = [];
  sock.on("bidUpdate", (e) => events.push(["bid", e]));
  sock.on("auctionClosed", (e) => events.push(["closed", e]));
  await new Promise((r) => sock.on("connect", r));
  sock.emit("joinRoom", carId);
  await new Promise((r) => setTimeout(r, 100));

  const r = await alice.req("/api/bid", { method: "POST", json: { carId, amount: 840000 } });
  assert.equal(r.status, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(events[0][0], "bid");
  assert.equal(events[0][1].amount, 840000);
  const [[row]] = await pool.query("SELECT COUNT(*) AS n FROM bids WHERE car_id = ? AND amount = 840000", [carId]);
  assert.equal(row.n, 1, "the broadcast bid is really committed");

  // a rejected bid must not be broadcast
  await bob.req("/api/bid", { method: "POST", json: { carId, amount: 840000 } });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(events.filter((e) => e[0] === "bid").length, 1);

  // expire the auction and run the closer
  await pool.query("UPDATE cars SET auction_end = ? WHERE id = ?", [new Date(Date.now() - 1000), carId]);
  const closed = await app.runCloser();
  assert.deepEqual(closed, [{ carId, winnerId: ids.alice }]);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(events.at(-1), ["closed", { carId, winnerId: ids.alice }]);
  sock.close();
});

test("closing: winner recorded, dashboards updated, closer is idempotent, late bids rejected", { skip }, async () => {
  const [[car]] = await pool.query("SELECT status, is_live, winner_id FROM cars WHERE id = ?", [carId]);
  assert.equal(car.status, "closed");
  assert.equal(car.is_live, 0);
  assert.equal(car.winner_id, ids.alice);

  assert.deepEqual(await app.runCloser(), [], "second run closes nothing");

  const wins = (await alice.req("/buyer/wins")).json;
  assert.equal(wins.find((w) => w.id === carId).final_price, "840000.00");
  assert.equal((await bob.req("/buyer/wins")).json.some((w) => w.id === carId), false);
  assert.equal((await alice.req("/buyer/history")).json.find((r) => r.car_id === carId).result, "won");
  assert.equal((await bob.req("/buyer/history")).json.find((r) => r.car_id === carId).result, "lost");

  const sc = (await seller.req("/seller/cars")).json.find((c) => c.id === carId);
  assert.equal(sc.status, "closed");
  assert.equal(sc.winner, tag + "_alice");

  const stats = (await admin.req("/admin/stats")).json;
  assert.ok(stats.soldValue >= 840000 && stats.cars.closed >= 1);

  assert.equal((await bob.req("/api/bid", { method: "POST", json: { carId, amount: 990000 } })).status, 409);
});

test("closing: an expired-but-not-yet-closed auction already rejects bids; unsold cars close with no winner", { skip }, async () => {
  const id = await addCar(pool, { tag, sellerId: ids.seller, endsInMs: -5000 }); // ended, closer hasn't run
  const r = await alice.req("/api/bid", { method: "POST", json: { carId: id, amount: 200000 } });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /not active/);
  const closed = await app.runCloser();
  assert.deepEqual(closed.find((c) => c.carId === id), { carId: id, winnerId: null });
  const [[car]] = await pool.query("SELECT status, winner_id FROM cars WHERE id = ?", [id]);
  assert.deepEqual({ ...car }, { status: "closed", winner_id: null });
});

test("signup tells the user WHICH field is wrong (not a generic 'invalid role')", { skip }, async () => {
  const anon = new Client(app.base);
  const go = async (form) => (await anon.req("/signup", { method: "POST", form })).location;
  assert.equal(await go({ username: tag + "_ok", password: "longenough1", role: "admin" }), "/signup.html?error=invalid_role");
  assert.equal(await go({ username: "has space", password: "longenough1", role: "buyer" }), "/signup.html?error=invalid_username");
  assert.equal(await go({ username: "me@mail.com", password: "longenough1", role: "buyer" }), "/signup.html?error=invalid_username");
  assert.equal(await go({ username: tag + "_ok", password: "short", role: "buyer" }), "/signup.html?error=invalid_password");
  assert.equal(await go({ username: tag + "_ok", password: "longenough1", role: "buyer" }), "/signup.html?success=1");
  assert.equal(await go({ username: tag + "_ok", password: "longenough1", role: "buyer" }), "/signup.html?error=exists");
});
