ALTER TABLE orders
  ADD COLUMN scheduled_at timestamptz,
  ADD COLUMN platform_pct_at_choice numeric,
  ADD COLUMN partner_pct_at_choice numeric,
  ADD COLUMN agreement_reminder_at timestamptz,
  ADD COLUMN commission_due_at timestamptz,
  ADD COLUMN commission_paid_at timestamptz;

CREATE INDEX orders_agreement_reminder_idx ON orders(contact_revealed_at)
  WHERE status = 'assigned' AND agreement_reminder_at IS NULL;
