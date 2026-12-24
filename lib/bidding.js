// Pure bidding rules — no I/O, so they are trivial to unit test.
const MIN_INCREMENT = 10000; // ₹, matches the frontend copy
const MAX_BID = 9_999_999_999; // maximum whole-rupee value of DECIMAL(12,2)

function parseWholeNumber(value, max) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= max ? n : null;
}

function parseId(value) {
  return parseWholeNumber(value, 2_147_483_647); // signed MySQL INT primary key
}

function parseAmount(value) {
  return parseWholeNumber(value, MAX_BID);
}

/**
 * Decide whether a bid is acceptable. `car` is the locked row from the DB,
 * `highest` is the current max bid (or null if there are none yet).
 * Returns { ok: true } or { ok: false, status, error, minRequired? }.
 */
function evaluateBid({ car, highest, amount, buyerId, now = new Date() }) {
  if (car.status !== "approved" || !car.is_live || new Date(car.auction_end) <= now) {
    return { ok: false, status: 409, error: "Auction is not active" };
  }
  if (car.seller_id != null && Number(car.seller_id) === Number(buyerId)) {
    return { ok: false, status: 403, error: "You cannot bid on your own listing" };
  }
  const base = highest != null ? Number(highest) : Number(car.price);
  const minRequired = base + MIN_INCREMENT;
  if (amount < minRequired) {
    return {
      ok: false,
      status: 409,
      error: `Bid must be at least ₹${minRequired.toLocaleString("en-IN")}`,
      minRequired,
    };
  }
  return { ok: true, minRequired };
}

module.exports = { MIN_INCREMENT, MAX_BID, parseId, parseAmount, evaluateBid };
