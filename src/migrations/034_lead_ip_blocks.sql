-- Ограничивается приём новых заявок, остальные функции сайта доступны.
CREATE TABLE lead_ip_blocks (
  ip inet PRIMARY KEY,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
