const { enqueueEvent } = require("./outbox");

// Closes expired auctions and records the winner.
//
// Car rows are locked (FOR UPDATE) for the whole transaction, and /api/bid
// re-checks auction_end under the same lock, so a bid can never slip in between
// "pick the winner" and "mark closed".
//
// `now` comes from the app (the same clock /api/bid compares against), not from
// MySQL's NOW(): if the DB and app run in different time zones, the two paths
// would otherwise disagree about when an auction ends. (The old query also
// compared with `<`, while bidding rejects at `<=`.)
//
// Returns [{ carId, winnerId }] for the auctions closed in this run.
async function closeExpiredAuctions(pool, now = new Date(), { emitEvents = false } = {}) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [cars] = await conn.query(
      "SELECT id, seller_id, brand, model FROM cars WHERE status = 'approved' AND auction_end <= ? FOR UPDATE", [now]);
    const closed = [];
    for (const { id, seller_id: sellerId, brand, model } of cars) {
      const [top] = await conn.query(
        "SELECT buyer_id, amount FROM bids WHERE car_id = ? ORDER BY amount DESC, id ASC LIMIT 1", [id]);
      const winnerId = top.length ? top[0].buyer_id : null;
      await conn.query(
        "UPDATE cars SET is_live = FALSE, status = 'closed', winner_id = ? WHERE id = ?", [winnerId, id]);
      if (emitEvents) {
        // Same transaction as the status change: the event exists if and only if the car really closed.
        await enqueueEvent(conn, "auction.closed", { carId: id, winnerId, sellerId, brand, model, finalPrice: top.length ? Number(top[0].amount) : null });
      }
      closed.push({ carId: id, winnerId });
    }
    await conn.commit();
    return closed;
  } catch (err) {
    try { await conn.rollback(); } catch (_) { /* connection may already be gone */ }
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { closeExpiredAuctions };
