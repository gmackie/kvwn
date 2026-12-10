CREATE TABLE worker_metrics_bindings (
  script TEXT PRIMARY KEY NOT NULL,
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  environment TEXT NOT NULL
);

CREATE TABLE worker_hourly (
  script TEXT NOT NULL REFERENCES worker_metrics_bindings (script) ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  requests REAL NOT NULL,
  errors REAL NOT NULL,
  cpu_total_us REAL,
  cpu_p50_us REAL,
  cpu_p99_us REAL,
  wall_p95_us REAL,
  PRIMARY KEY (script, hour)
);
CREATE INDEX worker_hourly_retention ON worker_hourly (hour);

CREATE TABLE worker_metrics_evaluation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  completed_at INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL
);
INSERT INTO worker_metrics_evaluation (id, completed_at, attempted_at) VALUES (1, 0, 0);
