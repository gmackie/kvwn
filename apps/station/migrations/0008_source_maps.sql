CREATE TABLE source_maps (
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  release TEXT NOT NULL,
  path TEXT NOT NULL,
  debug_id TEXT,
  object_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, environment, release, path)
);
CREATE INDEX source_maps_by_debug_id ON source_maps (project_id, environment, debug_id, uploaded_at DESC)
  WHERE debug_id IS NOT NULL;
