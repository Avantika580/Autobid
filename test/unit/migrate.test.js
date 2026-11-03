const test = require("node:test");
const assert = require("node:assert/strict");
const { splitStatements } = require("../../lib/migrate");
const { isTransientDbError } = require("../../lib/dbErrors");

test("splitStatements strips comments (full-line and inline) and splits on semicolons", () => {
  const sql = `-- header; with a semicolon
    CREATE TABLE a (
      id INT,   -- inline; comment
      x INT
    );
    ALTER TABLE a ADD INDEX i (x);   
    `;
  const out = splitStatements(sql);
  assert.equal(out.length, 2);
  assert.match(out[0], /^CREATE TABLE a/);
  assert.ok(!out[0].includes("inline"));
  assert.match(out[1], /^ALTER TABLE a ADD INDEX i/);
});

test("splitStatements ignores empty input", () => {
  assert.deepEqual(splitStatements("-- nothing here\n\n"), []);
});

test("isTransientDbError flags outages/lock timeouts but not bugs", () => {
  for (const code of ["ECONNREFUSED", "PROTOCOL_CONNECTION_LOST", "ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"]) {
    assert.equal(isTransientDbError({ code }), true, code);
  }
  for (const code of ["ER_BAD_FIELD_ERROR", "ER_PARSE_ERROR", undefined]) assert.equal(isTransientDbError({ code }), false, String(code));
  assert.equal(isTransientDbError(null), false);
});
