-- A project's numeric ID and existing keys still address the same service.
CREATE TABLE apps (
  slug TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  inferred INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE app_environments (
  app_slug TEXT NOT NULL REFERENCES apps (slug) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  PRIMARY KEY (app_slug, environment)
);

CREATE TRIGGER catalogue_new_app AFTER INSERT ON apps
BEGIN
  INSERT INTO app_environments (app_slug, environment) VALUES (NEW.slug, 'production');
END;

ALTER TABLE projects ADD COLUMN app_slug TEXT REFERENCES apps (slug);
CREATE INDEX projects_app ON projects (app_slug);

INSERT INTO apps (slug, name, created_at, inferred) SELECT slug, name, created_at, 1 FROM projects;
UPDATE projects SET app_slug = slug;

CREATE TABLE project_environments (
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  environment TEXT NOT NULL,
  events_per_day INTEGER CHECK (events_per_day > 0),
  paused_until INTEGER,
  PRIMARY KEY (project_id, environment)
);

INSERT INTO project_environments (project_id, environment) SELECT id, 'production' FROM projects;

-- The previous Worker can still create a project during a deploy that applies D1 migrations first.
CREATE TRIGGER catalogue_new_project AFTER INSERT ON projects
BEGIN
  INSERT OR IGNORE INTO apps (slug, name, created_at, inferred)
    SELECT NEW.slug, NEW.name, NEW.created_at, 1 WHERE NEW.app_slug IS NULL;
  UPDATE projects SET app_slug = NEW.slug WHERE id = NEW.id AND NEW.app_slug IS NULL;
  INSERT INTO project_environments (project_id, environment) VALUES (NEW.id, 'production');
END;

-- Keep new non-production keys out of the table the previous Worker reads. If it rolls back it
-- refuses these keys instead of mistaking them for production.
CREATE TABLE project_environment_keys (
  public_key TEXT PRIMARY KEY NOT NULL,
  project_id INTEGER NOT NULL,
  environment TEXT NOT NULL CHECK (environment <> 'production'),
  label TEXT NOT NULL DEFAULT 'default',
  active INTEGER NOT NULL DEFAULT 1,
  allowed_origins TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (project_id, environment)
    REFERENCES project_environments (project_id, environment) ON DELETE CASCADE
);
CREATE INDEX project_environment_keys_project ON project_environment_keys (project_id, environment);

CREATE VIEW dsn_keys AS
  SELECT public_key, project_id, 'production' AS environment, label, active, allowed_origins, created_at
  FROM project_keys
  UNION ALL
  SELECT public_key, project_id, environment, label, active, allowed_origins, created_at
  FROM project_environment_keys;
