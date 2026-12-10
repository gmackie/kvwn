CREATE TABLE resource_metrics_bindings (
  kind TEXT NOT NULL CHECK (kind IN ('queue', 'd1')),
  resource_id TEXT NOT NULL,
  name TEXT NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  PRIMARY KEY (kind, resource_id)
);

CREATE TABLE resource_metrics_samples (
  kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  values_json TEXT NOT NULL,
  PRIMARY KEY (kind, resource_id, bucket),
  FOREIGN KEY (kind, resource_id)
    REFERENCES resource_metrics_bindings (kind, resource_id) ON DELETE CASCADE
);
CREATE INDEX resource_metrics_by_bucket ON resource_metrics_samples (kind, bucket);

CREATE TABLE resource_metrics_collection (
  kind TEXT PRIMARY KEY CHECK (kind IN ('queue', 'd1')),
  completed_hour INTEGER NOT NULL DEFAULT 0,
  attempted_at INTEGER NOT NULL DEFAULT 0
);
INSERT INTO resource_metrics_collection (kind) VALUES ('queue'), ('d1');
