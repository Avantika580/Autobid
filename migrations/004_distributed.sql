-- Tables that let several app servers cooperate (see README "Distributed mode").

-- Transactional outbox: an event row is written in the SAME transaction as the bid /
-- auction close that caused it, then published to RabbitMQ by a worker. If the broker
-- is down the row simply waits, so notifications are never silently lost.
CREATE TABLE IF NOT EXISTS outbox (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id      CHAR(36) NOT NULL,
  type          VARCHAR(50) NOT NULL,
  payload       JSON NOT NULL,
  created_at    DATETIME(3) NOT NULL,
  published_at  DATETIME(3) NULL,
  UNIQUE KEY uq_outbox_event (event_id),
  KEY idx_outbox_pending (published_at, id)
) ENGINE=InnoDB;

-- In-app notifications created by the worker. UNIQUE(event_id, user_id) makes the
-- worker idempotent: RabbitMQ may deliver a message twice, the user is notified once.
CREATE TABLE IF NOT EXISTS notifications (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id     INT NOT NULL,
  event_id    CHAR(36) NOT NULL,
  type        VARCHAR(30) NOT NULL,
  car_id      INT NULL,
  message     VARCHAR(255) NOT NULL,
  created_at  DATETIME(3) NOT NULL,
  read_at     DATETIME(3) NULL,
  UNIQUE KEY uq_notification_event_user (event_id, user_id),
  KEY idx_notifications_user (user_id, read_at, id),
  CONSTRAINT fk_notifications_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Login/signup attempt counters shared by every app server (an in-memory limiter
-- would let an attacker try N times PER SERVER).
CREATE TABLE IF NOT EXISTS rate_limits (
  rl_key    VARCHAR(255) NOT NULL PRIMARY KEY,
  hits      INT NOT NULL,
  reset_at  DATETIME(3) NOT NULL,
  KEY idx_rate_limits_reset (reset_at)
) ENGINE=InnoDB;
