-- Optional listing details collected by the seller form (fuel, odometer,
-- registration, insurance ...). Stored as one validated JSON object instead of
-- ten sparse columns; the API only accepts a fixed set of keys.
ALTER TABLE cars
  ADD COLUMN extra_details JSON NULL;
