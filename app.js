const express = require("express");
const bcrypt = require("bcryptjs");
const session = require("express-session");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { Server } = require("socket.io");

const { requireRole, pageGuard } = require("./middleware/auth");
const { parseId, parseAmount, evaluateBid } = require("./lib/bidding");
const { closeExpiredAuctions } = require("./lib/closeAuctions");
const { isTransientDbError } = require("./lib/dbErrors");
const { enqueueEvent } = require("./lib/outbox");

const ALLOWED_IMAGES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,30}$/;

function str(v, max) {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : null;
}

// Optional "Additional Car Details" from the seller form -> one validated JSON object.
const EXTRA_TEXT = { variant: 60, fuel_type: 30, transmission: 30, reg_no: 20, rc_status: 30,
                     service_history: 60, accident_history: 100, ownership: 30 };
const EXTRA_DATES = ["insurance", "puc"];
const EXTRA_INTS = { km_driven: [0, 2_000_000], inspection: [1, 10] };

/** Returns { value } (object or null) or { error } describing the first invalid field. */
function parseExtraDetails(b) {
  const out = {};
  const blank = (v) => v === undefined || v === null || String(v).trim() === "";
  for (const [k, max] of Object.entries(EXTRA_TEXT)) {
    if (blank(b[k])) continue;
    const v = str(b[k], max);
    if (v === null) return { error: `${k} is invalid or longer than ${max} characters` };
    out[k] = v;
  }
  for (const k of EXTRA_DATES) {
    if (blank(b[k])) continue;
    const v = String(b[k]).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) return { error: `${k} must be a date (YYYY-MM-DD)` };
    out[k] = v;
  }
  for (const [k, [lo, hi]] of Object.entries(EXTRA_INTS)) {
    if (blank(b[k])) continue;
    const n = Number(b[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) return { error: `${k} must be a whole number between ${lo} and ${hi}` };
    out[k] = n;
  }
  return { value: Object.keys(out).length ? out : null };
}

// MySQL returns JSON columns parsed, MariaDB as text: normalise both.
function shapeCar(row) {
  if (row && typeof row.extra_details === "string") {
    try { row.extra_details = JSON.parse(row.extra_details); } catch (_) { row.extra_details = null; }
  }
  return row;
}

// The client-supplied MIME type can be faked, so also check the real file bytes.
function looksLikeImage(filePath) {
  const fd = fs.openSync(filePath, "r");
  const b = Buffer.alloc(12);
  try { fs.readSync(fd, b, 0, 12, 0); } finally { fs.closeSync(fd); }
  const jpeg = b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  const png = b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const webp = b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP";
  return jpeg || png || webp;
}

function createApp({ pool, config, sessionStore, bus, rateLimitStore }) {
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server);

  // Uploads live in public/uploads by default; UPLOAD_DIR lets tests/deployments point elsewhere.
  const UPLOAD_DIR = config.uploadDir || path.join(__dirname, "public", "uploads");
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  // Identifies this server in the X-Served-By header, /healthz and logs (random per process in distributed mode).
  const instanceId = config.instanceId || "single";

  if (config.trustProxy) app.set("trust proxy", 1);

  // Distributed mode: events emitted by OTHER app servers arrive via RabbitMQ and are
  // re-emitted to this server's own Socket.IO clients (the origin skips its own messages).
  if (bus) bus.onRealtime(({ room, event, data }) => io.to(room).emit(event, data));
  // Local emit + best-effort relay to the other servers.
  const broadcast = (room, event, data) => { io.to(room).emit(event, data); if (bus) bus.publishRealtime(room, event, data); };

  // Lets you see (and the tests prove) which server answered a request.
  app.use((req, res, next) => { res.setHeader("X-Served-By", instanceId); next(); });

  // CSP is left off because the existing pages use inline scripts and CDN assets.
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(express.urlencoded({ extended: false, limit: "20kb" }));
  app.use(express.json({ limit: "20kb" }));
  app.use(
    session({
      store: sessionStore, // undefined -> in-memory (fine for tests/dev); server.js passes a MySQL store
      name: "autobid.sid",
      secret: config.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: config.cookieSecure,
        maxAge: 8 * 60 * 60 * 1000,
      },
    })
  );

  // Protected pages must be registered BEFORE express.static.
  app.get("/admin.html", pageGuard("admin"), (req, res) =>
    res.sendFile(path.join(__dirname, "public", "admin.html")));
  app.get("/seller.html", pageGuard("seller"), (req, res) =>
    res.sendFile(path.join(__dirname, "public", "seller.html")));
  app.get("/buyer.html", pageGuard("buyer"), (req, res) =>
    res.sendFile(path.join(__dirname, "public", "buyer.html")));
  app.use("/uploads", express.static(UPLOAD_DIR)); // no-op overlap when UPLOAD_DIR is public/uploads
  app.use(express.static(path.join(__dirname, "public")));

  const multerStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) =>
      cb(null, crypto.randomBytes(16).toString("hex") + ALLOWED_IMAGES[file.mimetype]),
  });
  const upload = multer({
    storage: multerStorage,
    limits: { fileSize: 5 * 1024 * 1024, files: 10 },
    fileFilter: (req, file, cb) => {
      if (ALLOWED_IMAGES[file.mimetype]) return cb(null, true);
      cb(Object.assign(new Error("Only JPEG, PNG or WebP images are allowed"), { status: 400 }));
    },
  });

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: config.loginRateLimitMax,
    standardHeaders: true,
    legacyHeaders: false,
    ...(rateLimitStore ? { store: rateLimitStore, passOnStoreError: true } : {}), // shared counters across servers
  });

  // ---- Pages & session ----------------------------------------------------
  app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
  app.get("/login", (req, res) => res.sendFile(path.join(__dirname, "public", "login.html")));
  app.get("/signup", (req, res) => res.sendFile(path.join(__dirname, "public", "signup.html")));
  app.get("/session-info", (req, res) => res.json(req.session.user || null));
  app.get("/logout", (req, res) => req.session.destroy(() => res.redirect("/login.html")));
  app.get("/healthz", async (req, res) => {
    try { await pool.query("SELECT 1"); res.json({ ok: true, instance: instanceId, broker: bus ? bus.ready : null }); }
    catch (_) { res.status(503).json({ ok: false }); }
  });

  // ---- Auth ---------------------------------------------------------------
  app.post("/signup", loginLimiter, async (req, res, next) => {
    try {
      const { username, password, role } = req.body;
      // Specific codes so the page can tell the user *what* to fix (it used to say
      // "Invalid role" for every kind of failure, including a too-short password).
      if (!["buyer", "seller"].includes(role)) return res.redirect("/signup.html?error=invalid_role");
      if (typeof username !== "string" || !USERNAME_RE.test(username)) return res.redirect("/signup.html?error=invalid_username");
      if (typeof password !== "string" || password.length < 8 || password.length > 72) return res.redirect("/signup.html?error=invalid_password");
      const [existing] = await pool.query("SELECT id FROM users WHERE username = ?", [username]);
      if (existing.length > 0) return res.redirect("/signup.html?error=exists");
      const hash = await bcrypt.hash(password, 10);
      await pool.query("INSERT INTO users (username, password, role) VALUES (?, ?, ?)", [username, hash, role]);
      res.redirect("/signup.html?success=1");
    } catch (err) { next(err); }
  });

  app.post("/login", loginLimiter, async (req, res, next) => {
    try {
      const { username, password, role } = req.body;
      if (typeof username !== "string" || typeof password !== "string" || typeof role !== "string") {
        return res.redirect("/login.html?error=1");
      }
      const [users] = await pool.query("SELECT * FROM users WHERE username = ? AND role = ?", [username, role]);
      if (!users.length || !(await bcrypt.compare(password, users[0].password))) {
        return res.redirect("/login.html?error=1");
      }
      const u = users[0];
      // New session id on login prevents session fixation.
      req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.user = { id: u.id, username: u.username, role: u.role };
        req.session.save((err2) => {
          if (err2) return next(err2);
          const dest = { admin: "/admin.html", buyer: "/index.html", seller: "/seller.html" }[u.role];
          res.redirect(dest || "/");
        });
      });
    } catch (err) { next(err); }
  });

  // ---- Seller: add car ----------------------------------------------------
  // Role check runs BEFORE multer, so an unauthorised request never writes a file.
  const wantsJson = (req) => req.accepts(["json", "html"]) === "json";
  app.post("/add-car", requireRole("seller"), upload.array("images", 10), async (req, res, next) => {
    const files = req.files || [];
    // Synchronous on purpose: by the time the client sees the error, the rejected bytes are gone.
    const cleanup = () => files.forEach((f) => { try { fs.unlinkSync(f.path); } catch (_) { /* already removed */ } });
    const reject = (msg) => { cleanup(); return res.status(400).json({ error: msg }); };
    try {
      const b = req.body;
      const showroom = str(b.showroom_name, 100);
      const location = str(b.location, 100);
      const brand = str(b.brand, 50);
      const model = str(b.model, 50);
      const description = str(b.description, 2000);
      const year = Number(b.year);
      const price = Number(b.price);
      const maxYear = new Date().getFullYear() + 1;
      if (!showroom || !location || !brand || !model || !description ||
          !Number.isInteger(year) || year < 1980 || year > maxYear ||
          !Number.isFinite(price) || price <= 0 || price > 1e9) {
        return reject("Invalid or missing car details (showroom, location, brand, model, year, price and description are required)");
      }
      if (files.length === 0) return reject("At least one image is required");
      if (!files.every((f) => looksLikeImage(f.path))) return reject("Files must be real JPEG, PNG or WebP images");
      const extra = parseExtraDetails(b);
      if (extra.error) return reject(extra.error);

      const images = files.map((f) => "/uploads/" + f.filename).join(",");
      const auctionEnd = new Date();
      auctionEnd.setDate(auctionEnd.getDate() + 3);

      // Atomic find-or-create (relies on UNIQUE(showrooms.name)): no race between two sellers.
      const [room] = await pool.query(
        "INSERT INTO showrooms (name, location) VALUES (?, ?) ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)",
        [showroom, location]);
      const [ins] = await pool.query(
        `INSERT INTO cars (brand, model, year, price, description, seller_id, status, images, showroom_id, auction_end, is_live, extra_details)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, FALSE, ?)`,
        [brand, model, year, price, description, req.session.user.id, images, room.insertId, auctionEnd,
         extra.value ? JSON.stringify(extra.value) : null]
      );
      if (wantsJson(req)) return res.status(201).json({ success: true, carId: ins.insertId });
      res.redirect("/seller.html");
    } catch (err) { cleanup(); next(err); }
  });

  // ---- Seller dashboard data ---------------------------------------------
  app.get("/seller/cars", requireRole("seller"), async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        `SELECT c.id, c.brand, c.model, c.year, c.price, c.status, c.auction_end, c.images,
                (SELECT MAX(amount) FROM bids WHERE car_id = c.id) AS highest_bid,
                (SELECT COUNT(*) FROM bids WHERE car_id = c.id) AS bid_count,
                w.username AS winner
         FROM cars c LEFT JOIN users w ON w.id = c.winner_id
         WHERE c.seller_id = ? ORDER BY c.id DESC LIMIT 200`, [req.session.user.id]);
      res.json(rows);
    } catch (err) { next(err); }
  });

  // ---- Admin moderation ---------------------------------------------------
  async function moderate(req, res, next, sql, params = []) {
    try {
      const carId = parseId(req.body.carId);
      if (!carId) return res.status(400).json({ error: "Invalid carId" });
      const [result] = await pool.query(sql, [...params, carId]);
      if (!result.affectedRows) return res.status(404).json({ error: "No pending car with that id" });
      res.sendStatus(200);
    } catch (err) { next(err); }
  }
  app.post("/admin/approve-car", requireRole("admin"), (req, res, next) =>
    moderate(req, res, next, "UPDATE cars SET status = 'approved', is_live = TRUE, auction_end = ? WHERE id = ? AND status = 'pending'", [new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)]));
  app.post("/admin/reject-car", requireRole("admin"), (req, res, next) =>
    moderate(req, res, next, "UPDATE cars SET status = 'rejected', is_live = FALSE WHERE id = ? AND status = 'pending'"));

  const CAR_STATUSES = ["pending", "approved", "rejected", "closed"];
  app.get("/admin/cars", requireRole("admin"), async (req, res, next) => {
    try {
      const status = req.query.status === undefined ? "pending" : String(req.query.status);
      if (status !== "all" && !CAR_STATUSES.includes(status)) return res.status(400).json({ error: "Invalid status filter" });
      const where = status === "all" ? "" : "WHERE c.status = ?";
      const [rows] = await pool.query(
        `SELECT c.id, c.brand, c.model, c.year, c.price, c.description, c.status, c.images, c.auction_end,
                c.extra_details, s.name AS showroom_name, s.location, u.username AS seller,
                w.username AS winner,
                (SELECT MAX(amount) FROM bids WHERE car_id = c.id) AS highest_bid
         FROM cars c
         JOIN showrooms s ON s.id = c.showroom_id
         JOIN users u ON u.id = c.seller_id
         LEFT JOIN users w ON w.id = c.winner_id
         ${where} ORDER BY c.id DESC LIMIT 200`, status === "all" ? [] : [status]);
      res.json(rows.map(shapeCar));
    } catch (err) { next(err); }
  });

  app.get("/admin/stats", requireRole("admin"), async (req, res, next) => {
    try {
      const [byStatus] = await pool.query("SELECT status, COUNT(*) AS n FROM cars GROUP BY status");
      const [byRole] = await pool.query("SELECT role, COUNT(*) AS n FROM users GROUP BY role");
      const [[bidTotals]] = await pool.query("SELECT COUNT(*) AS total_bids FROM bids");
      const [[sold]] = await pool.query(
        `SELECT COALESCE(SUM(m.top), 0) AS sold_value, COUNT(*) AS sold_count FROM
           (SELECT MAX(b.amount) AS top FROM bids b JOIN cars c ON c.id = b.car_id
            WHERE c.status = 'closed' AND c.winner_id IS NOT NULL GROUP BY b.car_id) m`);
      const [perDay] = await pool.query(
        `SELECT DATE_FORMAT(time, '%Y-%m-%d') AS day, COUNT(*) AS bids FROM bids
         WHERE time >= ? GROUP BY day ORDER BY day`, [new Date(Date.now() - 14 * 24 * 3600 * 1000)]);
      const count = (rows, key, val) => Number((rows.find((r) => r[key] === val) || {}).n || 0);
      res.json({
        cars: Object.fromEntries(CAR_STATUSES.map((st) => [st, count(byStatus, "status", st)])),
        users: { buyer: count(byRole, "role", "buyer"), seller: count(byRole, "role", "seller"), admin: count(byRole, "role", "admin") },
        totalBids: Number(bidTotals.total_bids),
        soldValue: Number(sold.sold_value),
        soldCount: Number(sold.sold_count),
        bidsPerDay: perDay.map((r) => ({ day: r.day, bids: Number(r.bids) })),
      });
    } catch (err) { next(err); }
  });

  // ---- Read endpoints -----------------------------------------------------
  const CAR_SELECT = `
    SELECT c.*, s.name AS showroom_name, s.location,
      (SELECT MAX(amount) FROM bids WHERE car_id = c.id) AS highest_bid
    FROM cars c JOIN showrooms s ON c.showroom_id = s.id`;

  app.get("/cars", async (req, res, next) => {
    try {
      const [cars] = await pool.query(`${CAR_SELECT} WHERE c.status = 'approved'`);
      res.json(cars.map(shapeCar));
    } catch (err) { next(err); }
  });

  app.get("/cars/:id", async (req, res, next) => {
    try {
      const id = parseId(req.params.id);
      if (!id) return res.status(400).json({ error: "Invalid id" });
      const [cars] = await pool.query(`${CAR_SELECT} WHERE c.id = ?`, [id]);
      if (!cars.length) return res.sendStatus(404);
      const car = cars[0];
      // Pending/rejected listings are visible only to their seller and admins.
      const u = req.session.user;
      const isPublic = car.status === "approved" || car.status === "closed";
      const isPrivileged = u && (u.role === "admin" || Number(u.id) === Number(car.seller_id));
      if (!isPublic && !isPrivileged) return res.sendStatus(404);
      res.json(shapeCar(car));
    } catch (err) { next(err); }
  });

  app.get("/api/bids/:carId", async (req, res, next) => {
    try {
      const carId = parseId(req.params.carId);
      if (!carId) return res.status(400).json({ error: "Invalid id" });
      const [cars] = await pool.query("SELECT status, seller_id FROM cars WHERE id = ?", [carId]);
      const car = cars[0];
      const u = req.session.user;
      if (!car || (!["approved", "closed"].includes(car.status) &&
          !(u && (u.role === "admin" || Number(u.id) === Number(car.seller_id))))) {
        return res.sendStatus(404);
      }
      const [bids] = await pool.query(
        "SELECT username, amount, time FROM bids WHERE car_id = ? ORDER BY amount DESC, id DESC", [carId]);
      res.json(bids);
    } catch (err) { next(err); }
  });

  // ---- Buyer dashboard data ----------------------------------------------
  // One row per car the buyer has bid on, with a status computed from live data.
  app.get("/buyer/history", requireRole("buyer"), async (req, res, next) => {
    try {
      const me = req.session.user.id;
      const [rows] = await pool.query(
        `SELECT c.id AS car_id, c.brand, c.model, c.year, c.status, c.auction_end, c.winner_id,
                mine.my_highest, mine.last_bid_time,
                (SELECT MAX(amount) FROM bids WHERE car_id = c.id) AS current_highest
         FROM (SELECT car_id, MAX(amount) AS my_highest, MAX(time) AS last_bid_time
               FROM bids WHERE buyer_id = ? GROUP BY car_id) mine
         JOIN cars c ON c.id = mine.car_id
         ORDER BY mine.last_bid_time DESC LIMIT 200`, [me]);
      res.json(rows.map((r) => {
        let result;
        if (r.status === "closed") result = Number(r.winner_id) === me ? "won" : "lost";
        else result = Number(r.my_highest) >= Number(r.current_highest) ? "winning" : "outbid";
        return { ...r, result };
      }));
    } catch (err) { next(err); }
  });

  app.get("/buyer/wins", requireRole("buyer"), async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        `SELECT c.id, c.brand, c.model, c.year, c.images,
                (SELECT MAX(amount) FROM bids WHERE car_id = c.id) AS final_price
         FROM cars c WHERE c.winner_id = ? AND c.status = 'closed' ORDER BY c.auction_end DESC LIMIT 200`,
        [req.session.user.id]);
      res.json(rows);
    } catch (err) { next(err); }
  });

  // ---- Place a bid --------------------------------------------------------
  // Transaction + SELECT ... FOR UPDATE serialises bids per car: a second bidder
  // blocks on the row lock, then re-reads the updated highest bid.
  app.post("/api/bid", requireRole("buyer"), async (req, res) => {
    const carId = parseId(req.body.carId);
    const amount = parseAmount(req.body.amount);
    if (!carId || !amount) {
      return res.status(400).json({ error: "carId and a whole-number amount are required" });
    }
    const { id: buyerId, username } = req.session.user;

    let conn;
    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      const [carRows] = await conn.query(
        "SELECT id, price, status, is_live, auction_end, seller_id, brand, model FROM cars WHERE id = ? FOR UPDATE", [carId]);
      if (!carRows.length) {
        await conn.rollback();
        return res.status(404).json({ error: "Car not found" });
      }
      const [hi] = await conn.query("SELECT MAX(amount) AS highest FROM bids WHERE car_id = ?", [carId]);
      const verdict = evaluateBid({ car: carRows[0], highest: hi[0].highest, amount, buyerId });
      if (!verdict.ok) {
        await conn.rollback();
        return res.status(verdict.status).json({ error: verdict.error, minRequired: verdict.minRequired });
      }

      // Who is being outbid? (read under the same row lock, so it cannot change underneath us)
      let previousBidderId = null;
      if (config.distributed && hi[0].highest != null) {
        const [prev] = await conn.query("SELECT buyer_id FROM bids WHERE car_id = ? ORDER BY amount DESC, id ASC LIMIT 1", [carId]);
        previousBidderId = prev.length ? prev[0].buyer_id : null;
      }
      await conn.query(
        "INSERT INTO bids (car_id, buyer_id, username, amount, time) VALUES (?, ?, ?, ?, NOW())",
        [carId, buyerId, username, amount]);
      // Outbox: the event is committed atomically with the bid; a worker publishes it later.
      if (previousBidderId && previousBidderId !== buyerId) {
        await enqueueEvent(conn, "bid.placed", { carId, amount, bidderId: buyerId, bidderName: username, previousBidderId,
          brand: carRows[0].brand, model: carRows[0].model });
      }
      await conn.commit();

      // Broadcast only after the commit.
      const bid = { carId, amount, username, time: new Date() };
      broadcast(`car_${carId}`, "bidUpdate", bid);
      res.status(200).json({ success: true, bid });
    } catch (err) {
      console.error("Bid transaction error:", err.code || err.message);
      if (conn) { try { await conn.rollback(); } catch (_) { /* connection lost */ } }
      // Temporary DB trouble -> 503 (retry); anything else is a bug -> 500.
      if (isTransientDbError(err)) {
        return res.status(503).json({ error: "Could not place bid right now. Please try again." });
      }
      res.status(500).json({ error: "Internal server error" });
    } finally {
      if (conn) conn.release();
    }
  });

  io.on("connection", (socket) => {
    socket.on("joinRoom", (carId) => {
      const id = parseId(carId);
      if (id) socket.join(`car_${id}`);
    });
  });

  // ---- Notifications (written by the worker from RabbitMQ events) ----------
  app.get("/notifications", requireRole("buyer", "seller", "admin"), async (req, res, next) => {
    try {
      const uid = req.session.user.id;
      const [items] = await pool.query(
        "SELECT id, type, car_id, message, created_at, read_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50", [uid]);
      const [[c]] = await pool.query("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL", [uid]);
      res.json({ unread: Number(c.n), items });
    } catch (err) { next(err); }
  });
  app.post("/notifications/read", requireRole("buyer", "seller", "admin"), async (req, res, next) => {
    try {
      await pool.query("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL", [new Date(), req.session.user.id]);
      res.json({ success: true });
    } catch (err) { next(err); }
  });

  // ---- Auction closer -----------------------------------------------------
  let closing = false;
  // With several app servers, every one runs this timer. A named MySQL lock lets only one
  // sweep at a time; the others skip (the row locks inside would also keep it correct).
  async function runCloser() {
    if (closing) return []; // sweeps never overlap on this server
    closing = true;
    let lockConn = null;
    try {
      lockConn = await pool.getConnection();
      const [[l]] = await lockConn.query("SELECT GET_LOCK('autobid_closer', 0) AS got");
      if (!l.got) return []; // another server is closing right now
      const closed = await closeExpiredAuctions(pool, new Date(), { emitEvents: config.distributed });
      for (const { carId, winnerId } of closed) broadcast(`car_${carId}`, "auctionClosed", { carId, winnerId });
      if (closed.length) console.log(`[${instanceId}] Closed ${closed.length} expired auction(s)`);
      return closed;
    } catch (err) {
      console.error("Auto-close error (will retry next tick):", err.code || err.message); // a DB outage must not crash us
      return [];
    } finally {
      if (lockConn) { try { await lockConn.query("SELECT RELEASE_LOCK('autobid_closer')"); } catch (_) { /* lock dies with the connection */ } lockConn.release(); }
      closing = false;
    }
  }

  // ---- Error handling -----------------------------------------------------
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof multer.MulterError) return res.status(400).json({ error: err.message });
    if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
    console.error("Unhandled error:", err);
    res.status(500).json({ error: "Internal server error" });
  });

  return { app, server, io, runCloser, broadcast };
}

module.exports = { createApp };
