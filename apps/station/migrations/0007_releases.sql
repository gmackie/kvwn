CREATE TABLE release_changes (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  release TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('deploy', 'rollback', 'build', 'ota', 'store', 'migration')),
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  UNIQUE (project_id, environment, source, external_id)
);

CREATE INDEX release_changes_recent ON release_changes (occurred_at DESC, id DESC);
CREATE INDEX session_hourly_recent ON session_hourly (hour);
