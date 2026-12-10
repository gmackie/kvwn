CREATE TABLE incidents (
  id INTEGER PRIMARY KEY,
  app_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  severity INTEGER NOT NULL CHECK (severity BETWEEN 1 AND 3),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'acknowledged', 'resolved')),
  title TEXT NOT NULL,
  owner TEXT,
  opened_by TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER,
  FOREIGN KEY (app_slug, environment) REFERENCES app_environments (app_slug, environment) ON DELETE CASCADE
);
CREATE UNIQUE INDEX incidents_active ON incidents (app_slug, environment) WHERE resolved_at IS NULL;
CREATE INDEX incidents_recent ON incidents (opened_at DESC, id DESC);

CREATE TABLE incident_timeline (
  id INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  alert_id TEXT UNIQUE
);
CREATE INDEX incident_timeline_by_incident ON incident_timeline (incident_id, id);

CREATE TRIGGER incident_opened AFTER INSERT ON incidents BEGIN
  INSERT INTO incident_timeline (incident_id, kind, actor, detail, occurred_at)
  VALUES (NEW.id, 'opened', NEW.opened_by, NEW.title, NEW.opened_at);
END;

CREATE TRIGGER incident_record_change AFTER INSERT ON incident_timeline
WHEN NEW.kind IN ('acknowledge', 'note', 'resolve')
BEGIN
  UPDATE incidents SET
    state = CASE NEW.kind WHEN 'acknowledge' THEN 'acknowledged' WHEN 'resolve' THEN 'resolved' ELSE state END,
    owner = CASE NEW.kind WHEN 'acknowledge' THEN NEW.actor ELSE owner END,
    resolved_at = CASE NEW.kind WHEN 'resolve' THEN NEW.occurred_at ELSE resolved_at END,
    updated_at = MAX(updated_at, NEW.occurred_at)
  WHERE id = NEW.incident_id;
END;

CREATE TRIGGER incident_open_from_alert AFTER INSERT ON alert_outbox
WHEN NEW.environment = 'production' AND NEW.kind IN ('uptime.down', 'release.crash-free', 'change.error-spike')
BEGIN
  INSERT INTO incidents (app_slug, environment, severity, title, opened_by, opened_at, updated_at)
  VALUES (NEW.app_slug, NEW.environment,
    CASE NEW.kind WHEN 'uptime.down' THEN 1 WHEN 'change.error-spike' THEN 2 ELSE 3 END,
    CASE NEW.kind WHEN 'uptime.down' THEN 'Uptime check down'
      WHEN 'change.error-spike' THEN 'Errors increased after a change' ELSE 'Crash-free rate below target' END,
    'station', NEW.created_at, NEW.created_at)
  ON CONFLICT (app_slug, environment) WHERE resolved_at IS NULL DO UPDATE
    SET severity = MIN(severity, excluded.severity), updated_at = MAX(updated_at, excluded.updated_at);
  INSERT INTO incident_timeline (incident_id, kind, actor, detail, occurred_at, alert_id)
  SELECT id, NEW.kind, 'station', NEW.reference, NEW.created_at, NEW.id
  FROM incidents WHERE app_slug = NEW.app_slug AND environment = NEW.environment AND resolved_at IS NULL;
END;

CREATE TRIGGER incident_record_recovery AFTER INSERT ON alert_outbox
WHEN NEW.kind = 'uptime.recovered' AND NEW.environment = 'production'
BEGIN
  INSERT INTO incident_timeline (incident_id, kind, actor, detail, occurred_at, alert_id)
  SELECT id, NEW.kind, 'station', NEW.reference, NEW.created_at, NEW.id
  FROM incidents WHERE app_slug = NEW.app_slug AND environment = NEW.environment AND resolved_at IS NULL;
END;

CREATE TABLE project_error_minutes (
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  minute INTEGER NOT NULL,
  errors INTEGER NOT NULL,
  PRIMARY KEY (project_id, minute)
);
CREATE INDEX project_error_minutes_retention ON project_error_minutes (minute);
