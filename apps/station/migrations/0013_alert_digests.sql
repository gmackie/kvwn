ALTER TABLE alert_outbox ADD COLUMN digest_id TEXT;
CREATE INDEX alert_digest_items ON alert_outbox (digest_id) WHERE digest_id IS NOT NULL;
