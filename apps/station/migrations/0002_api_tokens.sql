-- Tokens for the API (CLI, MCP, CI). Only a token's SHA-256 is stored: the token itself is shown
-- once, when it is made.
CREATE TABLE api_tokens (
  hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL, -- read | write | admin
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
