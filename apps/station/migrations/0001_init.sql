-- kvwn station, first schema: projects, issues and the counters around them.
-- All times are milliseconds since the epoch, in UTC. Hours are the start of the hour.

-- An app that reports to kvwn. `id` is the number at the end of its DSN.
CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  platform TEXT,
  created_at INTEGER NOT NULL,
  -- Limits. NULL means the station's default (see src/limits.ts).
  events_per_minute INTEGER,
  issue_events_per_minute INTEGER,
  events_per_day INTEGER,
  raw_per_issue_per_hour INTEGER,
  -- 1: count transactions, store nothing, and tell SDKs to stop sending them.
  drop_transactions INTEGER NOT NULL DEFAULT 1,
  -- JSON array of user fields to keep besides the id. NULL keeps none.
  keep_user_fields TEXT,
  -- Set when the daily cap is reached; ingest refuses errors until this time.
  paused_until INTEGER
);

-- DSN public keys. They ship inside apps, so they are identifiers, not secrets.
CREATE TABLE project_keys (
  public_key TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects (id),
  label TEXT NOT NULL DEFAULT 'default',
  active INTEGER NOT NULL DEFAULT 1,
  -- JSON array of origins a browser may send from. NULL allows any.
  allowed_origins TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX project_keys_project ON project_keys (project_id);

-- One row per distinct problem. `id` is the first 16 hex characters of the fingerprint that
-- created it, so two events handled at the same moment agree on the id.
CREATE TABLE issues (
  project_id INTEGER NOT NULL,
  id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unresolved', -- unresolved | resolved | ignored
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  value TEXT NOT NULL,
  culprit TEXT,
  level TEXT NOT NULL,
  platform TEXT NOT NULL,
  handled INTEGER, -- 0: never caught, a crash. NULL: the SDK did not say.
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  events INTEGER NOT NULL DEFAULT 0,
  first_release TEXT,
  last_release TEXT,
  resolved_at INTEGER,
  -- Set when a resolved issue happens again; cleared when it is resolved again.
  regressed_at INTEGER,
  regressions INTEGER NOT NULL DEFAULT 0,
  -- How many raw copies were kept in the hour starting at raw_window_start.
  raw_window_start INTEGER NOT NULL DEFAULT 0,
  raw_window_count INTEGER NOT NULL DEFAULT 0,
  sample_event_id TEXT,
  PRIMARY KEY (project_id, id)
);
CREATE INDEX issues_recent ON issues (project_id, status, last_seen);

-- Which issue a fingerprint belongs to. A separate table so that issues can be merged, and so a
-- clearer fingerprint (once source maps arrive) can join the issue that already exists.
CREATE TABLE fingerprints (
  project_id INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  PRIMARY KEY (project_id, fingerprint)
);
CREATE INDEX fingerprints_issue ON fingerprints (project_id, issue_id);

-- The raw events kept in R2: a capped sample per issue, not every event.
CREATE TABLE events (
  project_id INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  level TEXT NOT NULL,
  release TEXT,
  environment TEXT,
  title TEXT NOT NULL,
  object_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (project_id, event_id)
);
CREATE INDEX events_issue ON events (project_id, issue_id, timestamp);
CREATE INDEX events_received ON events (received_at);

-- Every event counts here, whether or not its raw copy was kept.
CREATE TABLE issue_hourly (
  project_id INTEGER NOT NULL,
  issue_id TEXT NOT NULL,
  hour INTEGER NOT NULL,
  events INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, issue_id, hour)
);

-- How an issue's events break down by release, environment, OS and device.
CREATE TABLE issue_tags (
  project_id INTEGER NOT NULL,
  issue_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  events INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, issue_id, key, value)
);

-- What happened to everything that arrived, so nothing disappears without a trace.
-- category: error | transaction | session | replay | ... (Sentry's rate-limit categories)
-- outcome:  accepted | rate_limited | over_quota | unsupported | invalid | too_large | client:<reason>
CREATE TABLE usage_hourly (
  project_id INTEGER NOT NULL,
  hour INTEGER NOT NULL,
  category TEXT NOT NULL,
  outcome TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, hour, category, outcome)
);

-- Release health. Sessions are never stored, only added up.
CREATE TABLE session_hourly (
  project_id INTEGER NOT NULL,
  release TEXT NOT NULL,
  environment TEXT NOT NULL,
  hour INTEGER NOT NULL,
  started INTEGER NOT NULL DEFAULT 0,
  exited INTEGER NOT NULL DEFAULT 0,
  errored INTEGER NOT NULL DEFAULT 0,
  crashed INTEGER NOT NULL DEFAULT 0,
  abnormal INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, release, environment, hour)
);
