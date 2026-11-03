// express-rate-limit store shared by all app servers (counters live in MySQL).
// With the default in-memory store each server counts separately, so a
// 20-attempt limit would really be 20 x (number of servers).
class MySQLRateLimitStore {
  constructor(pool) { this.pool = pool; this.localKeys = false; this.windowMs = 15 * 60 * 1000; }
  init(options) { this.windowMs = options.windowMs; }

  async increment(key) {
    const now = new Date(), reset = new Date(Date.now() + this.windowMs);
    // One atomic upsert: start a fresh window if the old one expired, else count up.
    await this.pool.query(
      `INSERT INTO rate_limits (rl_key, hits, reset_at) VALUES (?, 1, ?)
       ON DUPLICATE KEY UPDATE hits = IF(reset_at <= ?, 1, hits + 1), reset_at = IF(reset_at <= ?, VALUES(reset_at), reset_at)`,
      [key, reset, now, now]);
    const [[row]] = await this.pool.query("SELECT hits, reset_at FROM rate_limits WHERE rl_key = ?", [key]);
    return { totalHits: Number(row.hits), resetTime: new Date(row.reset_at) };
  }
  async decrement(key) { await this.pool.query("UPDATE rate_limits SET hits = GREATEST(hits - 1, 0) WHERE rl_key = ?", [key]); }
  async resetKey(key) { await this.pool.query("DELETE FROM rate_limits WHERE rl_key = ?", [key]); }
  async prune() { await this.pool.query("DELETE FROM rate_limits WHERE reset_at <= ?", [new Date()]); }
}
module.exports = { MySQLRateLimitStore };
