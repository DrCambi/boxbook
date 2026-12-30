-- MCP requests per workspace per minute, for the MAX_REQUESTS_PER_MINUTE cap. The cron prunes old minutes.
CREATE TABLE request_counts (
  workspace TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  minute    TEXT NOT NULL,                -- "2026-10-03T22:01" (UTC)
  count     INTEGER NOT NULL,
  PRIMARY KEY (workspace, minute)
);
