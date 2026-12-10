CREATE TABLE worker_burn_state (
  script TEXT PRIMARY KEY NOT NULL REFERENCES worker_metrics_bindings (script) ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  active_window INTEGER NOT NULL CHECK (active_window IN (0, 1, 6))
);

DROP TRIGGER incident_open_from_alert;
CREATE TRIGGER incident_open_from_alert AFTER INSERT ON alert_outbox
WHEN NEW.environment = 'production' AND NEW.kind IN (
  'uptime.down', 'release.crash-free', 'change.error-spike', 'worker.budget-burn'
)
BEGIN
  INSERT INTO incidents (app_slug, environment, severity, title, opened_by, opened_at, updated_at)
  VALUES (NEW.app_slug, NEW.environment,
    CASE NEW.kind WHEN 'uptime.down' THEN 1 WHEN 'release.crash-free' THEN 3 ELSE 2 END,
    CASE NEW.kind WHEN 'uptime.down' THEN 'Uptime check down'
      WHEN 'change.error-spike' THEN 'Errors increased after a change'
      WHEN 'worker.budget-burn' THEN 'Worker error budget burning'
      ELSE 'Crash-free rate below target' END,
    'station', NEW.created_at, NEW.created_at)
  ON CONFLICT (app_slug, environment) WHERE resolved_at IS NULL DO UPDATE
    SET severity = MIN(severity, excluded.severity), updated_at = MAX(updated_at, excluded.updated_at);
  INSERT INTO incident_timeline (incident_id, kind, actor, detail, occurred_at, alert_id)
  SELECT id, NEW.kind, 'station', NEW.reference, NEW.created_at, NEW.id
  FROM incidents WHERE app_slug = NEW.app_slug AND environment = NEW.environment AND resolved_at IS NULL;
END;
