// Pure bidding rules — no I/O, so they are trivial to unit test.
const MIN_INCREMENT = 10000; // ₹, matches the frontend copy
const MAX_BID = 10_000_000_000;

function parseId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseAmount(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0 || n > MAX_BID) return null;
  return n;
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
