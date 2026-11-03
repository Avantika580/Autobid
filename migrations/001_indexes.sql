-- Indexes for AutoBid's hot query paths.
-- Run this once against your existing `autobid` database:
--   mysql -u root -p autobid < migrations/001_indexes.sql

-- 1. Every bid placement and every bid-history fetch filters by car_id and
--    orders by amount. Without an index, MySQL does a full table scan of
--    `bids` and sorts in memory — fine at 100 rows, expensive at 500k.
ALTER TABLE bids
  ADD INDEX idx_bids_car_amount (car_id, amount DESC);

-- 2. The 60-second auto-close sweep filters on (status, auction_end).
--    Without this, it's a full scan of `cars` every minute.
ALTER TABLE cars
  ADD INDEX idx_cars_status_auction_end (status, auction_end);

-- 3. `GET /cars` and `GET /cars/:id` join on showroom_id.
ALTER TABLE cars
  ADD INDEX idx_cars_showroom_id (showroom_id);

-- 4. Look up a buyer's own bid history quickly (dashboards, "my bids").
ALTER TABLE bids
  ADD INDEX idx_bids_buyer_id (buyer_id);

-- ---------------------------------------------------------------------
-- How to verify these actually help — before/after with EXPLAIN:
-- ---------------------------------------------------------------------
--
-- 1. Before adding the index, run:
--      EXPLAIN SELECT MAX(amount) FROM bids WHERE car_id = 42;
--    You should see type = ALL (full table scan), possibly_keys = NULL,
--    rows = <total row count in bids>.
--
-- 2. Add idx_bids_car_amount, then re-run the same EXPLAIN.
--    You should now see type = ref, key = idx_bids_car_amount,
--    rows = <just the bids for car 42>.
--
-- 3. Same exercise for the auto-close query:
--      EXPLAIN SELECT id FROM cars WHERE auction_end < NOW() AND status = 'approved';
--    Before: type = ALL. After idx_cars_status_auction_end: type = range/ref.
--
-- Record the `rows` column before/after in your README/interview notes —
-- that's the concrete number that shows the index working, not just the
-- "type" column.
