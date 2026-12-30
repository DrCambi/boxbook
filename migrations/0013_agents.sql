-- Agent identities: each agent gets its own key (bba_..., only the hash is stored) and a registry row.
-- agent_mode: standard | signed | strict. owner_key_hash: the owner's signing key, when set.
ALTER TABLE workspaces ADD COLUMN agent_mode TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE workspaces ADD COLUMN owner_key_hash TEXT;

CREATE TABLE agents (id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE, slug TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '', place TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', key_hash TEXT NOT NULL UNIQUE, created_by TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), approved_at TEXT, last_checked_at TEXT, last_seen_at TEXT, revoked_at TEXT, UNIQUE (workspace, slug));
CREATE INDEX agents_workspace ON agents(workspace);
