ALTER TABLE project_environments ADD COLUMN destination TEXT NOT NULL DEFAULT 'unknown'
  CHECK (destination IN ('unknown', 'kvwn', 'sentry'));
ALTER TABLE project_environments ADD COLUMN configured_at INTEGER;
