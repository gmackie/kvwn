ALTER TABLE app_environments ADD COLUMN alerts_enabled INTEGER CHECK (alerts_enabled IN (0, 1));
ALTER TABLE app_environments ADD COLUMN alerts_since INTEGER NOT NULL DEFAULT 0;
ALTER TABLE app_environments ADD COLUMN raw_retention_days INTEGER CHECK (raw_retention_days BETWEEN 0 AND 30);

CREATE INDEX events_project_retention ON events (project_id, received_at);
