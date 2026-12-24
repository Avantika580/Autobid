const test = require("node:test");
const assert = require("node:assert/strict");
const { makeFakePool } = require("../helpers/fakePool");
const { start, login, userRow } = require("../helpers/harness");

const users = {
  buyer: userRow(1, "bob", "buyer"),
  seller: userRow(2, "sally", "seller"),
  admin: userRow(3, "root", "admin"),
};
const creds = (role) => ({ username: users[role].username, password: "password123", role });

// Fake DB: serves logins, one live car, and records writes.
function build(overrides = {}) {
  const car = { id: 10, price: 100000, status: "approved", is_live: 1, seller_id: 2,
                auction_end: new Date(Date.now() + 3600_000), ...overrides.car };
  const writes = [];
  const pool = makeFakePool((sql, p) => {
    if (overrides.failBids && /FROM cars WHERE id = \? FOR UPDATE/.test(sql)) {
      throw Object.assign(new Error("db down"), { code: "ECONNREFUSED" });
    }
    if (/FROM users WHERE username/.test(sql)) {
      const u = Object.values(users).find((x) => x.username === p[0] && x.role === p[1]);
      return u ? [u] : [];
    }
    if (/FROM cars WHERE id = \? FOR UPDATE/.test(sql)) return [car];
    if (/SELECT status, seller_id FROM cars WHERE id/.test(sql)) return p[0] === car.id ? [car] : [];
    if (/MAX\(amount\)/.test(sql)) return [{ highest: overrides.highest ?? null }];
    if (/^\s*(INSERT|UPDATE)/i.test(sql)) { writes.push(sql.trim().split(/\s+/)[0] + " " + sql.trim().split(/\s+/)[1]); return { affectedRows: 1, insertId: 99 }; }
    return [];
  });
  return { pool, writes };
}

const post = (base, path, { cookie, json, form } = {}) =>
  fetch(base + path, {
    method: "POST",
    redirect: "manual",
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(json ? { "Content-Type": "application/json" } : {}) },
    body: json ? JSON.stringify(json) : form,
  });

test("admin routes: 401 anonymous, 403 buyer/seller, 200 admin", async (t) => {
  const { pool, writes } = build();
  const s = await start(pool);
  t.after(s.close);

  assert.equal((await post(s.base, "/admin/approve-car", { json: { carId: 10 } })).status, 401);
  for (const role of ["buyer", "seller"]) {
    const cookie = await login(s.base, creds(role));
    assert.equal((await post(s.base, "/admin/approve-car", { cookie, json: { carId: 10 } })).status, 403);
    assert.equal((await post(s.base, "/admin/reject-car", { cookie, json: { carId: 10 } })).status, 403);
  }
  assert.equal(writes.length, 0, "no write may happen for unauthorised callers");

  const cookie = await login(s.base, creds("admin"));
  assert.equal((await post(s.base, "/admin/approve-car", { cookie, json: { carId: 10 } })).status, 200);
  assert.equal((await post(s.base, "/admin/approve-car", { cookie, json: { carId: "abc" } })).status, 400);
});

test("admin and seller pages redirect to login without the right role", async (t) => {
  const s = await start(build().pool);
  t.after(s.close);
  for (const page of ["/admin.html", "/seller.html"]) {
    const res = await fetch(s.base + page, { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "/login.html");
  }
  const cookie = await login(s.base, creds("buyer"));
  const res = await fetch(s.base + "/admin.html", { redirect: "manual", headers: { Cookie: cookie } });
  assert.equal(res.status, 302);
});

test("bidding requires a logged-in buyer", async (t) => {
  const { pool, writes } = build();
  const s = await start(pool);
  t.after(s.close);
  const body = { carId: 10, amount: 200000 };
  assert.equal((await post(s.base, "/api/bid", { json: body })).status, 401);
  const sellerCookie = await login(s.base, creds("seller"));
  assert.equal((await post(s.base, "/api/bid", { cookie: sellerCookie, json: body })).status, 403);
  assert.equal(writes.length, 0);
});

test("valid bid accepted; too-low and invalid bids rejected", async (t) => {
  const { pool, writes } = build({ highest: 150000 });
  const s = await start(pool);
  t.after(s.close);
  const cookie = await login(s.base, creds("buyer"));

  assert.equal((await post(s.base, "/api/bid", { cookie, json: { carId: 10, amount: 155000 } })).status, 409);
  assert.equal((await post(s.base, "/api/bid", { cookie, json: { carId: 10, amount: -5 } })).status, 400);
  assert.equal((await post(s.base, "/api/bid", { cookie, json: { carId: "x", amount: 200000 } })).status, 400);
  assert.equal(writes.length, 0);

  const ok = await post(s.base, "/api/bid", { cookie, json: { carId: 10, amount: 160000 } });
  assert.equal(ok.status, 200);
  assert.equal(writes.length, 1);
});

test("bid on a closed auction is rejected", async (t) => {
  const s = await start(build({ car: { status: "closed", is_live: 0 } }).pool);
  t.after(s.close);
  const cookie = await login(s.base, creds("buyer"));
  assert.equal((await post(s.base, "/api/bid", { cookie, json: { carId: 10, amount: 500000 } })).status, 409);
});

test("database failure during a bid returns 503, rolls back and releases the connection", async (t) => {
  const { pool } = build({ failBids: true });
  const s = await start(pool);
  t.after(s.close);
  const cookie = await login(s.base, creds("buyer"));
  const before = pool.log.released;
  const res = await post(s.base, "/api/bid", { cookie, json: { carId: 10, amount: 500000 } });
  assert.equal(res.status, 503);
  assert.equal(pool.log.rolledBack, 1);
  assert.ok(pool.log.released > before, "connection must be released");
});

test("add-car: anonymous 401; wrong role 403; non-image upload 400", async (t) => {
  const { pool, writes } = build();
  const s = await start(pool);
  t.after(s.close);

  assert.equal((await post(s.base, "/add-car")).status, 401);
  const buyerCookie = await login(s.base, creds("buyer"));
  assert.equal((await post(s.base, "/add-car", { cookie: buyerCookie })).status, 403);

  const cookie = await login(s.base, creds("seller"));
  const form = new FormData();
  for (const [k, v] of Object.entries({ showroom_name: "S", location: "Pune", brand: "A", model: "B", year: "2022", price: "500000", description: "d" })) form.append(k, v);
  form.append("images", new Blob(["not an image"], { type: "text/plain" }), "evil.txt");
  const res = await post(s.base, "/add-car", { cookie, form });
  assert.equal(res.status, 400);
  assert.equal(writes.length, 0);
});

test("login failure never reveals whether the user exists", async (t) => {
  const s = await start(build().pool);
  t.after(s.close);
  const bad = async (username, password) => {
    const r = await fetch(s.base + "/login", {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password, role: "buyer" }),
    });
    return r.headers.get("location");
  };
  assert.equal(await bad("bob", "wrong-password"), "/login.html?error=1");
  assert.equal(await bad("nobody", "whatever1"), "/login.html?error=1");
});

test("pending bid history is visible only to owner and admin; unknown listings return 404", async (t) => {
  const s = await start(build({ car: { status: "pending", is_live: 0 } }).pool);
  t.after(s.close);
  const history = (cookie, id = 10) => fetch(s.base + "/api/bids/" + id, { headers: cookie ? { Cookie: cookie } : {} });
  assert.equal((await history()).status, 404);
  assert.equal((await history(await login(s.base, creds("buyer")))).status, 404);
  assert.equal((await history(await login(s.base, creds("seller")))).status, 200);
  assert.equal((await history(await login(s.base, creds("admin")))).status, 200);
  assert.equal((await history(undefined, 999)).status, 404);
});

test("approved bid history remains visible without authentication", async (t) => {
  const s = await start(build().pool);
  t.after(s.close);
  assert.equal((await fetch(s.base + "/api/bids/10")).status, 200);
});
