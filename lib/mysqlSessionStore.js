// Minimal express-session store backed by the app's own MySQL pool.
// (Written in-house instead of adding a dependency: the popular package pulled in
// a vulnerable old mysql2.) Expiry timestamps are produced and compared by the app,
// so there is no DB-vs-app clock/time-zone mismatch.
const session = require("express-session");

class MySQLSessionStore extends session.Store {
  constructor(pool, { ttlMs = 8 * 60 * 60 * 1000, pruneEveryMs = 15 * 60 * 1000 } = {}) {
    super();
    this.pool = pool;
    this.ttlMs = ttlMs;
    this.timer = setInterval(() => this.prune().catch(() => {}), pruneEveryMs);
    this.timer.unref();
  }

  _expires(sess) {
    const e = sess && sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires) : null;
    return e && !Number.isNaN(e.getTime()) ? e : new Date(Date.now() + this.ttlMs);
  }

  get(sid, cb) {
    this.pool.query("SELECT data FROM sessions WHERE sid = ? AND expires > ?", [sid, new Date()]).then(
      ([rows]) => {
        if (!rows.length) return cb(null, null);
        try { cb(null, JSON.parse(rows[0].data)); } catch (err) { cb(null, null); } // corrupt row = no session
      },
      (err) => cb(err));
  }

  set(sid, sess, cb = () => {}) {
    this.pool.query(
      "INSERT INTO sessions (sid, expires, data) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE expires = VALUES(expires), data = VALUES(data)",
      [sid, this._expires(sess), JSON.stringify(sess)]).then(() => cb(null), cb);
  }

  touch(sid, sess, cb = () => {}) {
    this.pool.query("UPDATE sessions SET expires = ? WHERE sid = ?", [this._expires(sess), sid]).then(() => cb(null), cb);
  }

  destroy(sid, cb = () => {}) {
    this.pool.query("DELETE FROM sessions WHERE sid = ?", [sid]).then(() => cb(null), cb);
  }

  async prune() {
    await this.pool.query("DELETE FROM sessions WHERE expires <= ?", [new Date()]);
  }

  close() { clearInterval(this.timer); }
}

module.exports = { MySQLSessionStore };
