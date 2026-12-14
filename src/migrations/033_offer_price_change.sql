-- Отзыв и возврат заявки в поиск не обнуляют лимит.
ALTER TABLE offers ADD COLUMN price_changed_at timestamptz;
