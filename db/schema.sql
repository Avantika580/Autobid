-- ============================================================================
-- AutoBid - base schema (tables only)
-- ============================================================================
-- Database-agnostic: it creates tables in whichever database you are connected
-- to. Don't run this by hand - use the migration runner, which applies this file
-- and then migrations/*.sql exactly once each:
--
--   npm run migrate
--
-- No seed data. Create the admin account with:  npm run create-admin
-- ============================================================================

-- ----------------------------------------------------------------------------
-- users — buyers, sellers, and admins. One table, differentiated by `role`.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  username      VARCHAR(100) NOT NULL,
  password      VARCHAR(255) NOT NULL,   -- bcrypt hash, never plaintext
  role          ENUM('buyer', 'seller', 'admin') NOT NULL,
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_username (username)
) ENGINE=InnoDB;

-- ----------------------------------------------------------------------------
-- showrooms — a seller's dealership/listing location. Cars belong to one.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS showrooms (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  name          VARCHAR(150) NOT NULL,
  location      VARCHAR(255),
  UNIQUE KEY uq_showrooms_name (name)
) ENGINE=InnoDB;

-- ----------------------------------------------------------------------------
-- cars — auction listings. status/is_live/auction_end drive the auction
-- lifecycle: pending -> approved (live) -> closed (or rejected).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cars (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  brand         VARCHAR(100) NOT NULL,
  model         VARCHAR(100) NOT NULL,
  year          INT NOT NULL,
  price         DECIMAL(12, 2) NOT NULL,       -- starting/base price
  description   TEXT,
  seller_id     INT NOT NULL,
  status        ENUM('pending', 'approved', 'rejected', 'closed') NOT NULL DEFAULT 'pending',
  images        TEXT,                          -- comma-separated /uploads/... paths
  showroom_id   INT NOT NULL,
  auction_end   DATETIME NOT NULL,
  is_live       BOOLEAN NOT NULL DEFAULT FALSE,
  winner_id     INT DEFAULT NULL,
  created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT fk_cars_seller
    FOREIGN KEY (seller_id) REFERENCES users(id)
    ON DELETE CASCADE,

  CONSTRAINT fk_cars_showroom
    FOREIGN KEY (showroom_id) REFERENCES showrooms(id)
    ON DELETE RESTRICT,

  CONSTRAINT fk_cars_winner
    FOREIGN KEY (winner_id) REFERENCES users(id)
    ON DELETE SET NULL
) ENGINE=InnoDB;

-- ----------------------------------------------------------------------------
-- bids — every bid placed on a car. Append-only; highest amount per car_id
-- is the current winning bid (see idx_bids_car_amount in the index migration).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bids (
  id            INT AUTO_INCREMENT PRIMARY KEY,
  car_id        INT NOT NULL,
  buyer_id      INT NOT NULL,
  username      VARCHAR(100) NOT NULL,
  amount        DECIMAL(12, 2) NOT NULL,
  time          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT fk_bids_car
    FOREIGN KEY (car_id) REFERENCES cars(id)
    ON DELETE CASCADE,

  CONSTRAINT fk_bids_buyer
    FOREIGN KEY (buyer_id) REFERENCES users(id)
    ON DELETE CASCADE
) ENGINE=InnoDB;
