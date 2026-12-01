ALTER TABLE partner_clicks ADD COLUMN qr_visit_token text UNIQUE;

ALTER TABLE orders ADD COLUMN partner_qr_click_id bigint REFERENCES partner_clicks(id) ON DELETE SET NULL;
CREATE INDEX orders_partner_qr_click_idx ON orders (partner_qr_click_id) WHERE partner_qr_click_id IS NOT NULL;
