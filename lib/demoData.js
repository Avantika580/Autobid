// Demo data: the same cars, bids and accounts shown in the live preview.
// Idempotent: re-running removes the previous demo rows and recreates them with
// fresh auction times (so "ends in 5 hours" is always true).
const fs = require("fs");
const path = require("path");
const bcrypt = require("bcryptjs");

const H = 3600e3;
const USERS = [
  { username: "seller1", role: "seller" }, { username: "admin1", role: "admin" },
  { username: "buyer1", role: "buyer" }, { username: "rahul_k", role: "buyer" }, { username: "priya_s", role: "buyer" },
];
const SHOWROOMS = [["Shaw Toyota", "Hadapsar, Pune"], ["Hyundai Motors", "Wakad, Pune"], ["Maruti Suzuki Arena", "Wakad, Pune"],
  ["Tata Motors", "Baner, Pune"], ["PPS Mahindra", "Kothrud, Pune"], ["Pipada Kia", "Aundh, Pune"]];

// status: approved = live now, pending = waiting for admin, closed = finished (winner set from bids)
const CARS = [
  { slug: "fortuner", brand: "Toyota", model: "Fortuner", year: 2023, price: 3200000, status: "approved", endH: 5, showroom: "Shaw Toyota", hue: 20,
    extra: { variant: "2.8 4x4 Diesel", fuel_type: "Diesel", transmission: "Automatic", km_driven: 25000, reg_no: "MH14**2211", rc_status: "Valid", insurance: "2027-04-10", puc: "2027-10-12", service_history: "Yes", accident_history: "None", ownership: "1st Owner", inspection: 8 } },
  { slug: "creta", brand: "Hyundai", model: "Creta", year: 2021, price: 950000, status: "approved", endH: 26, showroom: "Hyundai Motors", hue: 210,
    extra: { variant: "SX Plus 1.5 Petrol", fuel_type: "Petrol", transmission: "Manual", km_driven: 20000, ownership: "1st Owner", inspection: 9 } },
  { slug: "ertiga", brand: "Maruti Suzuki", model: "Ertiga", year: 2022, price: 850000, status: "approved", endH: 50, showroom: "Maruti Suzuki Arena", hue: 340,
    extra: { fuel_type: "Petrol", transmission: "Manual", km_driven: 15000 } },
  { slug: "nexon", brand: "Tata", model: "Nexon", year: 2022, price: 800000, status: "approved", endH: 9, showroom: "Tata Motors", hue: 150,
    extra: { fuel_type: "Petrol", transmission: "Manual", km_driven: 18000, inspection: 7 } },
  { slug: "xuv700", brand: "Mahindra", model: "XUV700", year: 2023, price: 1800000, status: "pending", endH: 72, showroom: "PPS Mahindra", hue: 270,
    extra: { fuel_type: "Diesel", km_driven: 9000 } },
  { slug: "seltos", brand: "Kia", model: "Seltos", year: 2020, price: 900000, status: "closed", endH: -48, showroom: "Pipada Kia", hue: 100 },
  { slug: "city", brand: "Honda", model: "City", year: 2021, price: 700000, status: "closed", endH: -30, showroom: "Pipada Kia", hue: 60 },
];

// [car slug, bidder, amount, hours ago]
const BIDS = [
  ["fortuner", "priya_s", 3210000, 5], ["fortuner", "buyer1", 3230000, 3],
  ["creta", "rahul_k", 970000, 70], ["creta", "priya_s", 990000, 26],
  ["ertiga", "priya_s", 860000, 30],
  ["nexon", "rahul_k", 810000, 6], ["nexon", "buyer1", 820000, 4], ["nexon", "rahul_k", 830000, 1],
  ["seltos", "buyer1", 950000, 52], ["seltos", "rahul_k", 960000, 51],
  ["city", "rahul_k", 720000, 80], ["city", "buyer1", 740000, 79],
];

const svg = (label, hue) => `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},70%,55%)"/><stop offset="1" stop-color="hsl(${hue + 40},60%,25%)"/></linearGradient></defs><rect width="600" height="360" fill="url(#g)"/><path d="M110 230l40-70q10-18 30-18h240q20 0 32 16l48 72z" fill="rgba(255,255,255,.88)"/><rect x="80" y="220" width="440" height="60" rx="22" fill="rgba(255,255,255,.95)"/><circle cx="180" cy="286" r="34" fill="#111"/><circle cx="420" cy="286" r="34" fill="#111"/><text x="300" y="60" text-anchor="middle" font-family="sans-serif" font-size="34" fill="#fff" font-weight="700">${label}</text></svg>`;

async function removeDemo(pool) {
  const names = USERS.map((u) => u.username);
  const [ids] = await pool.query("SELECT id FROM users WHERE username IN (?)", [names]);
  const uid = ids.map((r) => r.id);
  if (uid.length) {
    await pool.query("DELETE FROM bids WHERE buyer_id IN (?) OR car_id IN (SELECT id FROM (SELECT id FROM cars WHERE seller_id IN (?)) c)", [uid, uid]);
    await pool.query("DELETE FROM cars WHERE seller_id IN (?)", [uid]);
    await pool.query("DELETE FROM users WHERE id IN (?)", [uid]);
  }
  await pool.query("DELETE FROM showrooms WHERE name IN (?) AND id NOT IN (SELECT showroom_id FROM cars)", [SHOWROOMS.map((s) => s[0])]);
}

async function seedDemo(pool, { password = "demo1234", uploadDir } = {}) {
  await removeDemo(pool);
  const hash = await bcrypt.hash(password, 10);
  const uid = {};
  for (const u of USERS) {
    const [r] = await pool.query("INSERT INTO users (username, password, role) VALUES (?, ?, ?)", [u.username, hash, u.role]);
    uid[u.username] = r.insertId;
  }
  const rid = {};
  for (const [name, loc] of SHOWROOMS) {
    const [r] = await pool.query("INSERT INTO showrooms (name, location) VALUES (?, ?) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)", [name, loc]);
    rid[name] = r.insertId;
  }
  if (uploadDir) fs.mkdirSync(uploadDir, { recursive: true });
  const now = Date.now(), cid = {};
  for (const c of CARS) {
    const file = `demo-${c.slug}.svg`;
    if (uploadDir) fs.writeFileSync(path.join(uploadDir, file), svg(`${c.brand} ${c.model}`, c.hue));
    const [r] = await pool.query(
      `INSERT INTO cars (brand, model, year, price, description, seller_id, status, images, showroom_id, auction_end, is_live, extra_details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.brand, c.model, c.year, c.price, `${c.year} ${c.brand} ${c.model}: well maintained, single owner, full service history.`,
       uid.seller1, c.status, "/uploads/" + file, rid[c.showroom], new Date(now + c.endH * H), c.status === "approved", c.extra ? JSON.stringify(c.extra) : null]);
    cid[c.slug] = r.insertId;
  }
  for (const [slug, who, amount, hoursAgo] of BIDS) {
    await pool.query("INSERT INTO bids (car_id, buyer_id, username, amount, time) VALUES (?, ?, ?, ?, ?)",
      [cid[slug], uid[who], who, amount, new Date(now - hoursAgo * H)]);
  }
  // closed auctions: the winner is the highest bidder, exactly as the real closer would record
  for (const c of CARS.filter((x) => x.status === "closed")) {
    const [[top]] = await pool.query("SELECT buyer_id FROM bids WHERE car_id = ? ORDER BY amount DESC, id ASC LIMIT 1", [cid[c.slug]]);
    await pool.query("UPDATE cars SET winner_id = ?, is_live = FALSE WHERE id = ?", [top.buyer_id, cid[c.slug]]);
  }
  return { users: USERS.length, cars: CARS.length, bids: BIDS.length, accounts: USERS.map((u) => `${u.username} (${u.role})`) };
}

module.exports = { seedDemo, removeDemo, DEMO_USERNAMES: USERS.map((u) => u.username) };
