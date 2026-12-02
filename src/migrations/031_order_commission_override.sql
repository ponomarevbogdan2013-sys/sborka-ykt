ALTER TABLE orders
  ADD COLUMN commission_override_rub integer
  CHECK (commission_override_rub BETWEEN 0 AND 9999999);
