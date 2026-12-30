-- Playbooks: reusable instructions the owner writes for agents ("new listing goes active -> draft an
-- email to buyers who might want it"). Per workspace like everything else; soft-deleted with archived_at.
CREATE TABLE playbooks (
  id          TEXT PRIMARY KEY,
  workspace   TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  slug        TEXT NOT NULL,
  title       TEXT NOT NULL,
  business    TEXT,                      -- when set, its triggers only fire for boxes of that business
  when_text   TEXT NOT NULL DEFAULT '',  -- plain-language "when this applies", shown in the overview
  steps       TEXT NOT NULL DEFAULT '',  -- markdown instructions for the agent
  audience    TEXT,                      -- JSON search filters: {role, tags, business, relation}
  template    TEXT,                      -- draft text with {box.title}-style placeholders
  triggers    TEXT NOT NULL DEFAULT '[]',-- JSON array, see src/playbooks.ts
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT,
  UNIQUE (workspace, slug)
);

-- Playbooks attached to a box (boxbook_save_box attach_playbooks / detach_playbooks).
CREATE TABLE box_playbooks (
  workspace   TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  box_id      TEXT NOT NULL REFERENCES boxes(id),
  playbook_id TEXT NOT NULL REFERENCES playbooks(id),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (box_id, playbook_id)
);
CREATE INDEX box_playbooks_playbook ON box_playbooks(playbook_id);

-- Every trigger fire, once per playbook + box + event + value: the key that makes triggers idempotent.
-- A fire creates a "Run playbook" task; nothing is ever sent.
CREATE TABLE playbook_fires (
  workspace   TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  playbook_id TEXT NOT NULL REFERENCES playbooks(id),
  box_id      TEXT NOT NULL REFERENCES boxes(id),
  event       TEXT NOT NULL,             -- status | attached | number | quiet
  value       TEXT NOT NULL,             -- e.g. "active", "price=350000", the quiet period's start
  task_id     TEXT,
  fired_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (playbook_id, box_id, event, value)
);
CREATE INDEX playbook_fires_workspace ON playbook_fires(workspace, fired_at);
