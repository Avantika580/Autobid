// Errors that mean "the database is temporarily unavailable" (retry later),
// as opposed to bugs, which should surface as HTTP 500.
const TRANSIENT = new Set([
  "PROTOCOL_CONNECTION_LOST", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE",
  "ER_LOCK_WAIT_TIMEOUT", "ER_LOCK_DEADLOCK", "ER_CON_COUNT_ERROR", "POOL_CLOSED",
]);
const isTransientDbError = (err) => TRANSIENT.has(err && err.code);
module.exports = { isTransientDbError };
