// Turns domain events into in-app notifications. Idempotent: INSERT IGNORE on
// UNIQUE(event_id, user_id), so a redelivered message never notifies twice.
const inr = (n) => "\u20B9" + Number(n).toLocaleString("en-IN");

async function add(pool, eventId, userId, type, carId, message) {
  await pool.query(
    "INSERT IGNORE INTO notifications (user_id, event_id, type, car_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [userId, eventId, type, carId, message.slice(0, 255), new Date()]);
}

async function handleEvent(pool, evt) {
  const p = evt.payload, car = `${p.brand} ${p.model}`;
  if (evt.type === "bid.placed") {
    if (p.previousBidderId && p.previousBidderId !== p.bidderId) {
      await add(pool, evt.eventId, p.previousBidderId, "outbid", p.carId,
        `You were outbid on the ${car}. The highest bid is now ${inr(p.amount)}.`);
    }
  } else if (evt.type === "auction.closed") {
    if (p.winnerId) {
      await add(pool, evt.eventId, p.winnerId, "won", p.carId, `You won the ${car} for ${inr(p.finalPrice)}!`);
      await add(pool, evt.eventId, p.sellerId, "sold", p.carId, `Your ${car} sold for ${inr(p.finalPrice)}.`);
    } else {
      await add(pool, evt.eventId, p.sellerId, "unsold", p.carId, `Your ${car} closed with no bids.`);
    }
  }
}

function startNotificationConsumer(pool, bus) {
  bus.consumeDomain({ queue: "autobid.notifications", keys: ["bid.placed", "auction.closed"], handler: (evt) => handleEvent(pool, evt) });
}

module.exports = { handleEvent, startNotificationConsumer };
