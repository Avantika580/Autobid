const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const { skip, openTestDb, startApp, Client } = require("../helpers/db");
const { seedDemo, removeDemo } = require("../../lib/demoData");

let pool, app;
before(async () => { if (skip) return; pool = await openTestDb(); app = await startApp(pool); });
after(async () => { if (skip) return; await removeDemo(pool); await app.close(); await pool.end(); });

test("seeding twice is idempotent and produces coherent data", { skip }, async () => {
  await seedDemo(pool, { uploadDir: app.uploadDir });
  const r = await seedDemo(pool, { uploadDir: app.uploadDir });
  assert.deepEqual([r.users, r.cars, r.bids], [5, 7, 12]);
  const count = async (sql) => (await pool.query(sql))[0][0].n;
  assert.equal(await count("SELECT COUNT(*) n FROM users WHERE username IN ('seller1','admin1','buyer1','rahul_k','priya_s')"), 5);
  assert.equal(await count("SELECT COUNT(*) n FROM cars WHERE seller_id = (SELECT id FROM users WHERE username='seller1')"), 7);
  assert.equal(fs.readdirSync(app.uploadDir).filter((f) => f.startsWith("demo-")).length, 7);
});

test("demo accounts work through the real app: statuses, wins and the admin queue", { skip }, async () => {
  const login = async (u, role) => { const c = new Client(app.base); const x = await c.req("/login", { method: "POST", form: { username: u, password: "demo1234", role } }); assert.equal(x.status, 302); assert.ok(!/error/.test(x.location)); return c; };
  const buyer = await login("buyer1", "buyer");
  const hist = Object.fromEntries((await buyer.req("/buyer/history")).json.map((h) => [h.model, h.result]));
  assert.deepEqual(hist, { Fortuner: "winning", Nexon: "outbid", Seltos: "lost", City: "won" });
  assert.equal((await buyer.req("/buyer/wins")).json[0].model, "City");

  const admin = await login("admin1", "admin");
  const pending = (await admin.req("/admin/cars?status=pending")).json;
  assert.deepEqual(pending.map((c) => c.model), ["XUV700"]);

  const live = (await new Client(app.base).req("/cars")).json;
  assert.deepEqual(live.map((c) => c.model).sort(), ["Creta", "Ertiga", "Fortuner", "Nexon"]);
  assert.equal(live.find((c) => c.model === "Fortuner").extra_details.fuel_type, "Diesel");
  // live auctions really are live: the closer must not touch them
  assert.deepEqual(await app.runCloser().then((c) => c.filter((x) => live.some((l) => l.id === x.carId))), []);
});
