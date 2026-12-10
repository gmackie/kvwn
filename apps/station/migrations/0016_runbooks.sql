CREATE TABLE runbooks (
  app_slug TEXT NOT NULL,
  environment TEXT NOT NULL,
  instructions TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app_slug, environment),
  FOREIGN KEY (app_slug, environment)
    REFERENCES app_environments (app_slug, environment) ON DELETE CASCADE
);
