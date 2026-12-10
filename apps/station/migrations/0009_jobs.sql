CREATE TABLE job_monitors (
  id INTEGER PRIMARY KEY,
  app_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  slug TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL,
  grace_minutes INTEGER NOT NULL,
  runtime_minutes INTEGER NOT NULL,
  sdk_project_id INTEGER REFERENCES projects (id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'waiting',
  deadline_at INTEGER NOT NULL,
  latest_run INTEGER,
  last_check_in_at INTEGER,
  UNIQUE (app_slug, environment, slug),
  FOREIGN KEY (app_slug, environment) REFERENCES app_environments (app_slug, environment) ON DELETE CASCADE
);
CREATE INDEX job_monitors_due ON job_monitors (deadline_at)
  WHERE enabled = 1 AND state NOT IN ('missed', 'timed_out');

CREATE TABLE job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES job_monitors (id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'error')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (job_id, run_id)
);
CREATE INDEX job_runs_retention ON job_runs (started_at);

CREATE TRIGGER job_run_started AFTER INSERT ON job_runs BEGIN
  UPDATE job_monitors SET latest_run = NEW.id, state = NEW.status,
    last_check_in_at = NEW.started_at,
    deadline_at = NEW.started_at + 60000 * (
      CASE WHEN NEW.status = 'running' THEN runtime_minutes ELSE interval_minutes + grace_minutes END
    )
  WHERE id = NEW.job_id AND (latest_run IS NULL OR NEW.id > latest_run);
  INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
    SELECT 'job.failed/' || id || '/' || NEW.id, app_slug, environment, 'job.failed', slug, NEW.started_at
    FROM job_monitors WHERE id = NEW.job_id AND NEW.status = 'error';
END;

CREATE TRIGGER job_run_finished AFTER UPDATE OF status ON job_runs BEGIN
  UPDATE job_monitors SET state = NEW.status, last_check_in_at = NEW.finished_at,
    deadline_at = MAX(NEW.started_at + 60000 * (interval_minutes + grace_minutes),
      NEW.finished_at + 60000 * grace_minutes)
  WHERE id = NEW.job_id AND latest_run = NEW.id;
  INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
    SELECT 'job.failed/' || id || '/' || NEW.id, app_slug, environment, 'job.failed', slug, NEW.finished_at
    FROM job_monitors WHERE id = NEW.job_id AND NEW.status = 'error';
END;

CREATE TRIGGER job_run_overdue AFTER UPDATE OF state ON job_monitors
WHEN NEW.state IN ('missed', 'timed_out') AND NEW.state <> OLD.state
BEGIN
  INSERT OR IGNORE INTO alert_outbox (id, app_slug, environment, kind, reference, created_at)
    VALUES ('job.' || NEW.state || '/' || NEW.id || '/' || NEW.deadline_at, NEW.app_slug,
      NEW.environment, 'job.' || NEW.state, NEW.slug, NEW.deadline_at);
END;
