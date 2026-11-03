// Minimal in-memory stand-in for a mysql2 pool. `handler(sql, params)` returns
// the rows (array) or an OkPacket-like object; throw to simulate DB failure.
function makeFakePool(handler) {
  const log = { queries: [], begun: 0, committed: 0, rolledBack: 0, released: 0 };
  const run = async (sql, params) => {
    log.queries.push(sql.replace(/\s+/g, " ").trim());
    const out = await handler(sql, params);
    return [out];
  };
  return {
    log,
    query: run,
    async getConnection() {
      return {
        query: run,
        beginTransaction: async () => { log.begun++; },
        commit: async () => { log.committed++; },
        rollback: async () => { log.rolledBack++; },
        release: () => { log.released++; },
      };
    },
  };
}
module.exports = { makeFakePool };
