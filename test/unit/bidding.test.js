const test = require("node:test");
const assert = require("node:assert/strict");
const { parseId, parseAmount, evaluateBid, MIN_INCREMENT } = require("../../lib/bidding");

const future = new Date(Date.now() + 3600_000);
const past = new Date(Date.now() - 3600_000);
const car = (o = {}) => ({ price: 100000, status: "approved", is_live: 1, auction_end: future, seller_id: 7, ...o });

test("parseId accepts positive integers only", () => {
  assert.equal(parseId("5"), 5);
  for (const bad of [0, -1, "abc", 1.5, null, undefined, true, [5], "0x5", "1e3", 2147483648, "1; DROP TABLE cars"]) assert.equal(parseId(bad), null);
});

test("parseAmount rejects non-integers, negatives, NaN and absurd values", () => {
  assert.equal(parseAmount("110000"), 110000);
  assert.equal(parseAmount(9999999999), 9999999999);
  for (const bad of [0, -5, "x", NaN, Infinity, 1.5, 1e12, null, true, [110000], "0x100", "1e4", 10000000000]) assert.equal(parseAmount(bad), null);
});

test("first bid must reach starting price + increment", () => {
  assert.equal(evaluateBid({ car: car(), highest: null, amount: 100000 + MIN_INCREMENT - 1, buyerId: 1 }).ok, false);
  assert.equal(evaluateBid({ car: car(), highest: null, amount: 100000 + MIN_INCREMENT, buyerId: 1 }).ok, true);
});

test("later bids must beat current highest + increment", () => {
  const r = evaluateBid({ car: car(), highest: "150000.00", amount: 155000, buyerId: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
  assert.equal(r.minRequired, 160000);
});

test("rejects non-approved, not-live and expired auctions", () => {
  for (const c of [car({ status: "pending" }), car({ status: "closed" }), car({ is_live: 0 }), car({ auction_end: past })]) {
    const r = evaluateBid({ car: c, highest: null, amount: 999999, buyerId: 1 });
    assert.equal(r.ok, false);
    assert.equal(r.error, "Auction is not active");
  }
});

test("seller cannot bid on own car", () => {
  const r = evaluateBid({ car: car(), highest: null, amount: 999999, buyerId: 7 });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
});
