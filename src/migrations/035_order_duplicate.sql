ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_chk;
ALTER TABLE orders ADD CONSTRAINT orders_status_chk
  CHECK (status IN ('open','assigned','agreed','en_route','working','done','cancelled','expired','spam','duplicate'));
