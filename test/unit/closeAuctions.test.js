const test = require("node:test");
const assert = require("node:assert/strict");
const { closeExpiredAuctions } = require("../../lib/closeAuctions");
const { makeFakePool } = require("../helpers/fakePool");

test("closes each expired car and records the highest bidder as winner", async () => {
  const updates = [];
  const pool = makeFakePool((sql, p) => {
    if (/FROM cars WHERE status/.test(sql)) return [{ id: 1 }, { id: 2 }];
    if (/FROM bids/.test(sql)) return p[0] === 1 ? [{ buyer_id: 42 }] : [];
    if (/UPDATE cars/.test(sql)) { updates.push(p); return { affectedRows: 1 }; }
  });
  assert.deepEqual(await closeExpiredAuctions(pool), [{ carId: 1, winnerId: 42 }, { carId: 2, winnerId: null }]);
  assert.deepEqual(updates, [[42, 1], [null, 2]]);
  assert.equal(pool.log.committed, 1);
  assert.equal(pool.log.released, 1);
});

test("rolls back, releases the connection and rethrows on DB failure", async () => {
  const pool = makeFakePool((sql) => {
    if (/FROM cars WHERE status/.test(sql)) return [{ id: 1 }];
    throw Object.assign(new Error("lost connection"), { code: "PROTOCOL_CONNECTION_LOST" });
  });
  await assert.rejects(() => closeExpiredAuctions(pool), /lost connection/);
  assert.equal(pool.log.rolledBack, 1);
  assert.equal(pool.log.committed, 0);
  assert.equal(pool.log.released, 1);
});
