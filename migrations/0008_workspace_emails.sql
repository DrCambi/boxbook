-- Who gets which workspace: every signed-in email belongs to exactly one workspace (the email is the
-- key), so the Access identity picks the workspace. Replaces members; sharing between workspaces
-- will be grants, not memberships. Emails are stored normalized (trimmed, lowercase).
CREATE TABLE workspace_emails (
  email       TEXT PRIMARY KEY,
  workspace   TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  verified_at TEXT,                 -- first time Access (or a link code) proved this email
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX workspace_emails_workspace ON workspace_emails(workspace);

-- An email in several workspaces keeps the one it owns, else the first by name.
INSERT INTO workspace_emails (email, workspace, created_at)
  SELECT lower(trim(email)), workspace, created_at FROM members WHERE true
  ORDER BY role = 'owner' DESC, workspace
  ON CONFLICT (email) DO NOTHING;
DROP TABLE members;
