// Usage: ADMIN_USERNAME=... ADMIN_PASSWORD=... npm run create-admin
// Creates (or resets the password of) an admin account. Nothing is hardcoded.
require("dotenv").config();
const mysql = require("mysql2/promise");
const bcrypt = require("bcryptjs");
const { loadDbConfig } = require("../config");

(async () => {
  const { ADMIN_USERNAME: u, ADMIN_PASSWORD: p } = process.env;
  if (!u || !p || p.length < 12) {
    console.error("Set ADMIN_USERNAME and ADMIN_PASSWORD (min 12 chars) in the environment.");
    process.exit(1);
  }
  const conn = await mysql.createConnection(loadDbConfig());
  const hash = await bcrypt.hash(p, 10);
  const [rows] = await conn.query("SELECT id FROM users WHERE username = ?", [u]);
  if (rows.length) {
    await conn.query("UPDATE users SET password = ?, role = 'admin' WHERE id = ?", [hash, rows[0].id]);
    console.log(`Updated admin '${u}'`);
  } else {
    await conn.query("INSERT INTO users (username, password, role) VALUES (?, ?, 'admin')", [u, hash]);
    console.log(`Created admin '${u}'`);
  }
  await conn.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
