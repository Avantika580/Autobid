-- Hand-run version of what `npm run benchmark` automates. Run against a table with
-- realistic volume, once before and once after migrations/001_indexes.sql, and
-- compare the `type`, `key` and `rows` columns.
EXPLAIN SELECT MAX(amount) FROM bids WHERE car_id = 42;
EXPLAIN SELECT id FROM cars WHERE status = 'approved' AND auction_end <= NOW();
EXPLAIN SELECT username, amount, time FROM bids WHERE car_id = 42 ORDER BY amount DESC, id DESC;
EXPLAIN SELECT car_id, MAX(amount) FROM bids WHERE buyer_id = 7 GROUP BY car_id;
