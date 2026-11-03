// RabbitMQ client used in distributed mode.
//
//  realtime  (fanout, non-durable): every app server gets every bidUpdate/auctionClosed event
//            and re-emits it to ITS OWN Socket.IO clients. Best-effort: clients also re-fetch
//            from the API, so a missed event only costs a little freshness.
//  domain    (topic, durable): events that must not be lost (outbid / won / sold notifications).
//            Persistent messages + publisher confirms + manual acks + retry + dead-letter queue.
//
// The app never depends on the broker to accept a bid: if RabbitMQ is down, bids still
// work, realtime events fall back to local-only, and domain events wait in the DB outbox.
const amqp = require("amqplib");

const REALTIME_EX = "autobid.realtime";
const DOMAIN_EX = "autobid.domain";
const DEAD_EX = "autobid.dead";
const DEAD_QUEUE = "autobid.dead.letters";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Bus {
  constructor({ url, instanceId, log = console }) {
    this.url = url; this.instanceId = instanceId; this.log = log;
    this.conn = null; this.pubCh = null; this.ready = false; this.closed = false;
    this.subs = []; this.attempt = 0; this.timer = null;
  }

  /** Starts connecting. Never throws and never blocks the app: the broker may come up later. */
  async start() {
    await this._connect().catch((err) => this._failed(err));
  }

  async _connect() {
    const conn = await amqp.connect(this.url, { heartbeat: 15 });
    conn.on("error", () => {}); // 'close' follows and handles reconnection
    conn.on("close", () => {
      this.ready = false; this.pubCh = null; this.conn = null;
      if (!this.closed) { this.log.warn("RabbitMQ connection lost; will reconnect"); this._schedule(); }
    });
    const ch = await conn.createConfirmChannel();
    ch.on("error", () => {});
    await ch.assertExchange(REALTIME_EX, "fanout", { durable: false });
    await ch.assertExchange(DOMAIN_EX, "topic", { durable: true });
    await ch.assertExchange(DEAD_EX, "fanout", { durable: true });
    await ch.assertQueue(DEAD_QUEUE, { durable: true });
    await ch.bindQueue(DEAD_QUEUE, DEAD_EX, "");
    this.conn = conn; this.pubCh = ch; this.ready = true; this.attempt = 0;
    for (const s of this.subs) await this._attach(s);
    this.log.log("✅ RabbitMQ connected");
  }

  _failed(err) {
    this.log.warn(`RabbitMQ unavailable (${err.code || err.message}); retrying`);
    this._schedule();
  }

  _schedule() {
    if (this.closed || this.timer) return;
    const delay = Math.min(1000 * 2 ** this.attempt++, 10000);
    this.timer = setTimeout(() => {
      this.timer = null;
      this._connect().catch((err) => this._failed(err));
    }, delay);
    this.timer.unref();
  }

  // ---- publishing ----------------------------------------------------------
  /** Best-effort realtime broadcast to the other app servers. Returns false if the broker is down. */
  publishRealtime(room, event, data) {
    if (!this.ready) return false;
    try {
      const body = Buffer.from(JSON.stringify({ origin: this.instanceId, room, event, data }));
      return this.pubCh.publish(REALTIME_EX, "", body, { persistent: false });
    } catch (_) { return false; }
  }

  /** Durable publish; resolves once the broker has confirmed it. Rejects if the broker is down. */
  publishDomain(routingKey, body, messageId, headers = {}) {
    return new Promise((resolve, reject) => {
      if (!this.ready) return reject(new Error("broker unavailable"));
      try {
        this.pubCh.publish(DOMAIN_EX, routingKey, Buffer.from(JSON.stringify(body)),
          { persistent: true, contentType: "application/json", messageId, headers },
          (err) => (err ? reject(err) : resolve()));
      } catch (err) { reject(err); }
    });
  }

  // ---- consuming -----------------------------------------------------------
  onRealtime(handler) {
    const s = { kind: "realtime", handler };
    this.subs.push(s);
    if (this.ready) this._attach(s).catch((e) => this.log.warn("realtime subscribe failed: " + e.message));
  }

  consumeDomain({ queue, keys, handler, prefetch = 10, maxRetries = 5, retryDelayMs = 500 }) {
    const s = { kind: "domain", queue, keys, handler, prefetch, maxRetries, retryDelayMs };
    this.subs.push(s);
    if (this.ready) this._attach(s).catch((e) => this.log.warn("subscribe failed: " + e.message));
  }

  async _attach(s) {
    const ch = await this.conn.createChannel();
    ch.on("error", () => {});
    if (s.kind === "realtime") {
      const { queue } = await ch.assertQueue("", { exclusive: true, autoDelete: true });
      await ch.bindQueue(queue, REALTIME_EX, "");
      await ch.consume(queue, (m) => {
        if (!m) return;
        try { const msg = JSON.parse(m.content.toString()); if (msg.origin !== this.instanceId) s.handler(msg); } catch (_) { /* ignore bad message */ }
      }, { noAck: true });
      return;
    }
    await ch.assertQueue(s.queue, { durable: true, arguments: { "x-dead-letter-exchange": DEAD_EX } });
    for (const k of s.keys) await ch.bindQueue(s.queue, DOMAIN_EX, k);
    await ch.prefetch(s.prefetch);
    await ch.consume(s.queue, (m) => { if (m) this._handle(s, ch, m); });
  }

  // At-least-once: ack only after the handler succeeded. Failures retry with backoff, then dead-letter.
  async _handle(s, ch, m) {
    const tries = Number((m.properties.headers || {})["x-retries"] || 0);
    try {
      await s.handler(JSON.parse(m.content.toString()), m);
      ch.ack(m);
    } catch (err) {
      try {
        if (tries >= s.maxRetries) {
          this.log.error(`Dead-lettering message after ${tries} retries: ${err.message}`);
          return ch.nack(m, false, false); // goes to autobid.dead.letters via the DLX
        }
        await sleep(s.retryDelayMs * 2 ** tries);
        await this.publishDomain(m.fields.routingKey, JSON.parse(m.content.toString()), m.properties.messageId,
          { ...(m.properties.headers || {}), "x-retries": tries + 1 });
        ch.ack(m);
      } catch (_) { try { ch.nack(m, false, true); } catch (__) { /* channel closed: broker redelivers */ } }
    }
  }

  async close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    try { await this.conn?.close(); } catch (_) { /* already closed */ }
  }
}

module.exports = { Bus, DEAD_QUEUE };
