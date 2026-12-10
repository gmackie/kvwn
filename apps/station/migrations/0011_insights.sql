CREATE TABLE insights (
  id TEXT PRIMARY KEY NOT NULL,
  app_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  title TEXT NOT NULL,
  evidence TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  closed_at INTEGER,
  FOREIGN KEY (app_slug, environment) REFERENCES app_environments (app_slug, environment) ON DELETE CASCADE
);
CREATE INDEX insights_active ON insights (app_slug, environment, last_seen_at DESC) WHERE closed_at IS NULL;

CREATE TABLE insight_evaluation (id INTEGER PRIMARY KEY CHECK (id = 1), completed_at INTEGER NOT NULL);
INSERT INTO insight_evaluation (id, completed_at) VALUES (1, 0);
