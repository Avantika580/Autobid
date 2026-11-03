const bcrypt = require("bcryptjs");
const { createApp } = require("../../app");
const { loadConfig } = require("../../config");

async function start(pool) {
  const config = loadConfig({ NODE_ENV: "test", LOGIN_RATE_LIMIT_MAX: "1000" });
  const { server, io } = createApp({ pool, config });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    close: () => new Promise((r) => { io.close(); server.close(r); }),
  };
}

// Log in through the real /login route; returns a Cookie header value.
async function login(base, { username, password, role }) {
  const res = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password, role }),
  });
  const cookie = (res.headers.get("set-cookie") || "").split(";")[0];
  if (!cookie) throw new Error("login did not set a session cookie");
  return cookie;
}

const userRow = (id, username, role, password = "password123") =>
  ({ id, username, role, password: bcrypt.hashSync(password, 4) });

module.exports = { start, login, userRow };
