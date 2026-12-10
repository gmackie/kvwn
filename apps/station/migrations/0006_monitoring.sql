CREATE TABLE uptime_monitors (
  id INTEGER PRIMARY KEY,
  app_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  slug TEXT NOT NULL,
  url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'up', 'down')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER,
  last_status_code INTEGER,
  last_latency_ms INTEGER,
  UNIQUE (app_slug, environment, slug),
  FOREIGN KEY (app_slug, environment) REFERENCES app_environments (app_slug, environment) ON DELETE CASCADE
);

CREATE TABLE uptime_runs (
  monitor_id INTEGER NOT NULL REFERENCES uptime_monitors (id) ON DELETE CASCADE,
  minute INTEGER NOT NULL,
  success INTEGER NOT NULL,
  status_code INTEGER,
  latency_ms INTEGER NOT NULL,
  PRIMARY KEY (monitor_id, minute)
);
CREATE INDEX uptime_runs_retention ON uptime_runs (minute);

CREATE TABLE uptime_hourly (
  monitor_id INTEGER NOT NULL REFERENCES uptime_monitors (id) ON DELETE CASCADE,
  hour INTEGER NOT NULL,
  checks INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  PRIMARY KEY (monitor_id, hour)
);
CREATE TRIGGER roll_up_uptime AFTER INSERT ON uptime_runs BEGIN
  INSERT INTO uptime_hourly (monitor_id, hour, checks, passed, latency_ms)
  VALUES (NEW.monitor_id, NEW.minute / 3600000 * 3600000, 1, NEW.success, NEW.latency_ms)
  ON CONFLICT (monitor_id, hour) DO UPDATE SET
    checks = checks + 1, passed = passed + excluded.passed, latency_ms = latency_ms + excluded.latency_ms;
END;

CREATE TABLE uptime_outages (
  monitor_id INTEGER NOT NULL REFERENCES uptime_monitors (id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  recovered_at INTEGER,
  PRIMARY KEY (monitor_id, started_at)
);
CREATE UNIQUE INDEX uptime_open_outage ON uptime_outages (monitor_id) WHERE recovered_at IS NULL;

CREATE TABLE alert_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  app_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  kind TEXT NOT NULL,
  reference TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  delivered_at INTEGER
);
CREATE INDEX alerts_pending ON alert_outbox (environment, created_at) WHERE delivered_at IS NULL;
CREATE INDEX alerts_by_app ON alert_outbox (app_slug, delivered_at);

CREATE TRIGGER open_uptime_outage AFTER UPDATE OF status ON uptime_monitors
WHEN NEW.status = 'down' AND OLD.status <> 'down'
BEGIN
  INSERT INTO uptime_outages (monitor_id, started_at) VALUES (NEW.id, OLD.last_checked_at);
  INSERT INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
  VALUES ('uptime.down/' || NEW.id || '/' || NEW.last_checked_at, NEW.app_slug, NEW.environment,
    'uptime.down', NEW.slug, NEW.last_checked_at);
END;

CREATE TRIGGER close_uptime_outage AFTER UPDATE OF status ON uptime_monitors
WHEN NEW.status = 'up' AND OLD.status = 'down'
BEGIN
  UPDATE uptime_outages SET recovered_at = NEW.last_checked_at
    WHERE monitor_id = NEW.id AND recovered_at IS NULL;
  INSERT INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
  VALUES ('uptime.recovered/' || NEW.id || '/' || NEW.last_checked_at, NEW.app_slug, NEW.environment,
    'uptime.recovered', NEW.slug, NEW.last_checked_at);
END;
