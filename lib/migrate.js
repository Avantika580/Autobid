// Tiny, dependency-free migration runner.
//
//  - Applies db/schema.sql first, then migrations/*.sql in filename order.
//  - Records each applied file in `schema_migrations`, so every file runs once.
//  - Adopting an existing database is safe: "already exists" errors (duplicate
//    index / column) are treated as "already applied" instead of aborting.
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
// MySQL error numbers meaning "this change is already in place".
const ALREADY_APPLIED = new Set([1060 /* dup column */, 1061 /* dup index name */, 1050 /* table exists */]);

function splitStatements(sql) {
  return sql
    .replace(/--[^\n]*/g, "") // strip comments (none of our SQL has '--' inside strings)
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

function listMigrationFiles() {
  const dir = path.join(ROOT, "migrations");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort() : [];
  return [
    { name: "000_schema.sql", file: path.join(ROOT, "db", "schema.sql") },
    ...files.map((f) => ({ name: f, file: path.join(dir, f) })),
  ];
}

async function applyMigrations(pool, log) {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name VARCHAR(255) PRIMARY KEY,
    applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);

  const [done] = await pool.query("SELECT name FROM schema_migrations");
  const applied = new Set(done.map((r) => r.name));
  const ran = [];

  for (const { name, file } of listMigrationFiles()) {
    if (applied.has(name)) continue;
    for (const stmt of splitStatements(fs.readFileSync(file, "utf8"))) {
      try {
        await pool.query(stmt);
      } catch (err) {
        if (ALREADY_APPLIED.has(err.errno)) {
          log.log(`  (${name}) already in place, skipping: ${err.sqlMessage}`);
          continue;
        }
        throw new Error(`Migration ${name} failed: ${err.message}`);
      }
    }
    await pool.query("INSERT INTO schema_migrations (name) VALUES (?)", [name]);
    ran.push(name);
    log.log(`✅ applied ${name}`);
  }
  if (!ran.length) log.log("Database is up to date.");
  return ran;
}

// Several replicas may start at the same moment (docker compose --scale app=3). A named
// lock makes exactly one of them apply migrations while the others wait, then find
// everything already applied.
async function migrate(pool, log = console) {
  const lockConn = await pool.getConnection();
  try {
    const [[l]] = await lockConn.query("SELECT GET_LOCK('autobid_migrate', 120) AS got");
    if (!l.got) throw new Error("Could not acquire the migration lock (another migration is taking too long)");
    return await applyMigrations(pool, log);
  } finally {
    try { await lockConn.query("SELECT RELEASE_LOCK('autobid_migrate')"); } catch (_) { /* connection gone: lock released */ }
    lockConn.release();
  }
}

module.exports = { migrate, splitStatements };
