-- Server-side login sessions (used by lib/mysqlSessionStore.js), so users stay
-- logged in across restarts/deploys instead of living in process memory.
CREATE TABLE IF NOT EXISTS sessions (
  sid      VARCHAR(128) NOT NULL PRIMARY KEY,
  expires  DATETIME NOT NULL,
  data     MEDIUMTEXT NOT NULL,
  KEY idx_sessions_expires (expires)
) ENGINE=InnoDB;
