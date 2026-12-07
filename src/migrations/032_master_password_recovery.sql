ALTER TABLE masters
  ADD COLUMN password_recovery_requested_at timestamptz,
  ADD COLUMN password_recovery_hash text UNIQUE,
  ADD COLUMN password_recovery_expires_at timestamptz;
