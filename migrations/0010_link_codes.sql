-- One-time codes to link another email to a workspace (/settings): shown once, stored as SHA-256,
-- valid 10 minutes, usable once.
CREATE TABLE link_codes (
  code_hash  TEXT PRIMARY KEY,
  workspace  TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  used_at    TEXT,
  used_by    TEXT
);
CREATE INDEX link_codes_workspace ON link_codes(workspace);
