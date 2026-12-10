-- Retain usage_hourly as the production counter so the previous Worker can write during deploys.
CREATE TABLE environment_usage_hourly (
  project_id INTEGER NOT NULL,
  environment TEXT NOT NULL CHECK (environment <> 'production'),
  hour INTEGER NOT NULL,
  category TEXT NOT NULL,
  outcome TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, environment, hour, category, outcome)
);

CREATE VIEW usage_by_environment AS
  SELECT project_id, 'production' AS environment, hour, category, outcome, quantity
  FROM usage_hourly
  UNION ALL
  SELECT project_id, environment, hour, category, outcome, quantity
  FROM environment_usage_hourly;

-- Fingerprints and issue IDs remain shared by a service's environments.
CREATE TABLE issue_environments (
  project_id INTEGER NOT NULL,
  issue_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  events INTEGER NOT NULL,
  raw_window_start INTEGER NOT NULL DEFAULT 0,
  raw_window_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, issue_id, environment),
  FOREIGN KEY (project_id, issue_id) REFERENCES issues (project_id, id) ON DELETE CASCADE
);

INSERT INTO issue_environments (project_id, issue_id, environment, first_seen, last_seen, events)
  SELECT project_id, id, 'production', first_seen, last_seen, events FROM issues;

-- The previous consumer can finish a batch after this migration. The new consumer writes its
-- environment counts before updating the aggregate, so only older writes leave a gap here.
CREATE TRIGGER roll_up_legacy_issue AFTER UPDATE OF events ON issues
WHEN NEW.events > OLD.events
BEGIN
  INSERT INTO issue_environments (project_id, issue_id, environment, first_seen, last_seen, events)
    SELECT NEW.project_id, NEW.id, 'production', NEW.first_seen, NEW.last_seen, NEW.events - counted
    FROM (
      SELECT COALESCE(SUM(events), 0) AS counted FROM issue_environments
      WHERE project_id = NEW.project_id AND issue_id = NEW.id
    )
    WHERE NEW.events > counted
  ON CONFLICT (project_id, issue_id, environment) DO UPDATE SET
    first_seen = MIN(first_seen, excluded.first_seen),
    last_seen = MAX(last_seen, excluded.last_seen),
    events = events + excluded.events;
END;
