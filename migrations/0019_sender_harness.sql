CREATE TABLE oauth_apps (
  workspace TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  oauth_client_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  client_title TEXT NOT NULL DEFAULT '',
  product TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  oauth_redirect TEXT NOT NULL DEFAULT '',
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (workspace, oauth_client_id)
);
CREATE INDEX oauth_apps_workspace_seen ON oauth_apps(workspace, last_seen_at);
CREATE INDEX oauth_apps_workspace_app ON oauth_apps(workspace, app_id);
CREATE INDEX oauth_apps_prune ON oauth_apps(last_seen_at) WHERE label = '';

ALTER TABLE mail ADD COLUMN from_client TEXT;
ALTER TABLE mail ADD COLUMN from_declared TEXT;
ALTER TABLE mail ADD COLUMN from_app TEXT;
