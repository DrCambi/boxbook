-- Workspaces: one Worker and one D1 serve several people, each at <PUBLIC_URL>/<workspace>/mcp.
-- Every data table gets a workspace column; slugs are unique per workspace. Existing rows move to
-- the workspace 'main'. Rename it with `npm run admin -- workspace rename main <slug>`: every
-- workspace column follows (ON UPDATE CASCADE).
--
-- SQLite can't drop a UNIQUE column constraint or add a NOT NULL column without a default, so the
-- tables are rebuilt. Order avoids foreign-key violations without disabling enforcement: child rows
-- are stashed and their tables dropped first, parents are rebuilt and renamed, then children are
-- recreated against the new parents.

CREATE TABLE workspaces (
  slug           TEXT PRIMARY KEY
                 CHECK (length(slug) BETWEEN 2 AND 40 AND slug NOT GLOB '*[^a-z0-9-]*' AND slug NOT IN ('mcp', 'authorize', 'oauth')),
  name           TEXT NOT NULL,
  owner_email    TEXT,
  timezone       TEXT NOT NULL DEFAULT 'America/New_York',
  digest_hour    INTEGER NOT NULL DEFAULT 7 CHECK (digest_hour BETWEEN 0 AND 23),
  digest_enabled INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO workspaces (slug, name) VALUES ('main', 'Main');

-- Who may sign in to a workspace. Roles beyond owner are used by sharing (grants).
CREATE TABLE members (
  workspace  TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  email      TEXT NOT NULL COLLATE NOCASE,
  role       TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'editor', 'contributor', 'viewer')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (workspace, email)
);

-- Per-workspace notification settings, AES-GCM encrypted with the SECRETS_KEY Worker secret
-- (value = "v1:<iv>:<ciphertext>", base64url; workspace and name are the additional data).
CREATE TABLE workspace_secrets (
  workspace  TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  name       TEXT NOT NULL CHECK (name IN ('telegram_bot_token', 'telegram_chat_id', 'resend_api_key', 'reminder_email_to', 'reminder_email_from')),
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (workspace, name)
);

-- Long-lived tokens for headless callers (smoke test, Hermes), one workspace each. Only the
-- SHA-256 of the token is stored; it's shown once when created (npm run admin -- token create).
CREATE TABLE api_tokens (
  id           TEXT PRIMARY KEY,
  workspace    TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  label        TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_by   TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at   TEXT,
  last_used_at TEXT,
  revoked_at   TEXT
);
CREATE INDEX api_tokens_workspace ON api_tokens(workspace);

-- 1. Stash the child tables' rows and drop them.
CREATE TABLE stash_box_contacts AS SELECT * FROM box_contacts;
CREATE TABLE stash_links AS SELECT * FROM links;
CREATE TABLE stash_notes AS SELECT * FROM notes;
CREATE TABLE stash_tasks AS SELECT * FROM tasks;
DROP TABLE box_contacts;
DROP TABLE links;
DROP TABLE notes;
DROP TABLE tasks;

-- 2. Contacts and boxes. business is checked by the app per workspace, not by a foreign key.
CREATE TABLE contacts_new (
  id                TEXT PRIMARY KEY,
  workspace         TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  slug              TEXT NOT NULL,
  name              TEXT NOT NULL,
  role              TEXT NOT NULL DEFAULT 'other' CHECK (role IN ('customer','vendor','coworker','partner','lead','other')),
  company           TEXT,
  title             TEXT,
  email             TEXT,
  email_alt         TEXT,
  phone_cell        TEXT,
  phone_office      TEXT,
  phone_other       TEXT,
  address           TEXT,
  website           TEXT,
  preferred_contact TEXT,
  business          TEXT,
  tags              TEXT NOT NULL DEFAULT '[]',
  summary           TEXT,
  body              TEXT NOT NULL DEFAULT '',
  last_contact_at   TEXT,
  followup_days     INTEGER,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at       TEXT,
  UNIQUE (workspace, slug)
);
INSERT INTO contacts_new (id, workspace, slug, name, role, company, title, email, email_alt, phone_cell, phone_office, phone_other, address, website, preferred_contact, business, tags, summary, body, last_contact_at, followup_days, created_at, updated_at, archived_at)
  SELECT id, 'main', slug, name, role, company, title, email, email_alt, phone_cell, phone_office, phone_other, address, website, preferred_contact, business, tags, summary, body, last_contact_at, followup_days, created_at, updated_at, archived_at FROM contacts;
DROP TABLE contacts;
ALTER TABLE contacts_new RENAME TO contacts;
CREATE INDEX contacts_role ON contacts(workspace, role) WHERE archived_at IS NULL;
CREATE INDEX contacts_business ON contacts(workspace, business) WHERE archived_at IS NULL;
CREATE INDEX contacts_email ON contacts(workspace, email);

CREATE TABLE boxes_new (
  id                TEXT PRIMARY KEY,
  workspace         TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  slug              TEXT NOT NULL,
  title             TEXT NOT NULL,
  business          TEXT,
  kind              TEXT NOT NULL DEFAULT 'project',
  status            TEXT NOT NULL DEFAULT 'active',
  priority          INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  summary           TEXT,
  next_step         TEXT,
  due_at            TEXT,
  body              TEXT NOT NULL DEFAULT '',
  address           TEXT,
  price             REAL,
  price_label       TEXT,
  commission_pct    REAL,
  commission_amount REAL,
  close_date        TEXT,
  system_kw         REAL,
  value_notes       TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at       TEXT,
  UNIQUE (workspace, slug)
);
INSERT INTO boxes_new (id, workspace, slug, title, business, kind, status, priority, summary, next_step, due_at, body, address, price, price_label, commission_pct, commission_amount, close_date, system_kw, value_notes, created_at, updated_at, archived_at)
  SELECT id, 'main', slug, title, business, kind, status, priority, summary, next_step, due_at, body, address, price, price_label, commission_pct, commission_amount, close_date, system_kw, value_notes, created_at, updated_at, archived_at FROM boxes;
DROP TABLE boxes;
ALTER TABLE boxes_new RENAME TO boxes;
CREATE INDEX boxes_status ON boxes(workspace, status) WHERE archived_at IS NULL;
CREATE INDEX boxes_business ON boxes(workspace, business) WHERE archived_at IS NULL;

-- 3. Businesses: slugs per workspace.
CREATE TABLE businesses_new (
  workspace  TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  slug       TEXT NOT NULL,
  name       TEXT NOT NULL,
  summary    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (workspace, slug)
);
INSERT INTO businesses_new (workspace, slug, name, summary, created_at) SELECT 'main', slug, name, summary, created_at FROM businesses;
DROP TABLE businesses;
ALTER TABLE businesses_new RENAME TO businesses;

-- 4. The child tables again, against the new parents.
CREATE TABLE box_contacts (
  workspace  TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  box_id     TEXT NOT NULL REFERENCES boxes(id),
  contact_id TEXT NOT NULL REFERENCES contacts(id),
  relation   TEXT NOT NULL DEFAULT 'involved',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (box_id, contact_id, relation)
);
INSERT INTO box_contacts (workspace, box_id, contact_id, relation, created_at) SELECT 'main', box_id, contact_id, relation, created_at FROM stash_box_contacts;
CREATE INDEX box_contacts_contact ON box_contacts(contact_id);
CREATE INDEX box_contacts_workspace ON box_contacts(workspace);

CREATE TABLE links (
  id          TEXT PRIMARY KEY,
  workspace   TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  box_id      TEXT REFERENCES boxes(id),
  contact_id  TEXT REFERENCES contacts(id),
  kind        TEXT NOT NULL,
  ref         TEXT NOT NULL,
  title       TEXT,
  summary     TEXT,
  checked_at  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT,
  CHECK (box_id IS NOT NULL OR contact_id IS NOT NULL)
);
INSERT INTO links (id, workspace, box_id, contact_id, kind, ref, title, summary, checked_at, created_at, archived_at)
  SELECT id, 'main', box_id, contact_id, kind, ref, title, summary, checked_at, created_at, archived_at FROM stash_links;
CREATE UNIQUE INDEX links_unique ON links(workspace, kind, ref, IFNULL(box_id,''), IFNULL(contact_id,''));
CREATE INDEX links_box ON links(box_id);
CREATE INDEX links_contact ON links(contact_id);

CREATE TABLE notes (
  id          TEXT PRIMARY KEY,
  workspace   TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  box_id      TEXT REFERENCES boxes(id),
  contact_id  TEXT REFERENCES contacts(id),
  body        TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'chat',
  external    INTEGER NOT NULL DEFAULT 0,
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT,
  CHECK (box_id IS NOT NULL OR contact_id IS NOT NULL)
);
INSERT INTO notes (id, workspace, box_id, contact_id, body, source, external, occurred_at, created_at, archived_at)
  SELECT id, 'main', box_id, contact_id, body, source, external, occurred_at, created_at, archived_at FROM stash_notes;
CREATE INDEX notes_box ON notes(box_id, occurred_at);
CREATE INDEX notes_contact ON notes(contact_id, occurred_at);
CREATE INDEX notes_workspace ON notes(workspace, occurred_at);

CREATE TABLE tasks (
  id           TEXT PRIMARY KEY,
  workspace    TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  box_id       TEXT REFERENCES boxes(id),
  contact_id   TEXT REFERENCES contacts(id),
  title        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  due_at       TEXT,
  remind_at    TEXT,
  reminded_at  TEXT,
  repeat       TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT
);
INSERT INTO tasks (id, workspace, box_id, contact_id, title, status, due_at, remind_at, reminded_at, repeat, created_at, completed_at)
  SELECT id, 'main', box_id, contact_id, title, status, due_at, remind_at, reminded_at, repeat, created_at, completed_at FROM stash_tasks;
CREATE INDEX tasks_open_due ON tasks(workspace, due_at) WHERE status = 'open';
CREATE INDEX tasks_remind ON tasks(remind_at) WHERE status = 'open' AND reminded_at IS NULL;
CREATE INDEX tasks_box ON tasks(box_id);
CREATE INDEX tasks_contact ON tasks(contact_id);

DROP TABLE stash_box_contacts;
DROP TABLE stash_links;
DROP TABLE stash_notes;
DROP TABLE stash_tasks;

-- 5. Tables nothing references: docs, events, idempotency, meta.
CREATE TABLE docs_new (
  workspace  TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  key        TEXT NOT NULL,
  body       TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (workspace, key)
);
INSERT INTO docs_new (workspace, key, body, updated_at) SELECT 'main', key, body, updated_at FROM docs;
DROP TABLE docs;
ALTER TABLE docs_new RENAME TO docs;

CREATE TABLE events_new (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor     TEXT,
  client    TEXT,
  action    TEXT NOT NULL,
  entity    TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  data      TEXT
);
INSERT INTO events_new (id, workspace, at, actor, client, action, entity, entity_id, data)
  SELECT id, 'main', at, actor, client, action, entity, entity_id, data FROM events;
DROP TABLE events;
ALTER TABLE events_new RENAME TO events;
CREATE INDEX events_entity ON events(workspace, entity, entity_id);
CREATE INDEX events_at ON events(workspace, id);

CREATE TABLE idempotency_new (
  workspace  TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  key        TEXT NOT NULL,
  result     TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (workspace, key)
);
INSERT INTO idempotency_new (workspace, key, result, created_at) SELECT 'main', key, result, created_at FROM idempotency;
DROP TABLE idempotency;
ALTER TABLE idempotency_new RENAME TO idempotency;

CREATE TABLE meta_new (
  workspace TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  key       TEXT NOT NULL,
  value     TEXT NOT NULL,
  PRIMARY KEY (workspace, key)
);
INSERT INTO meta_new (workspace, key, value) SELECT 'main', key, value FROM meta;
DROP TABLE meta;
ALTER TABLE meta_new RENAME TO meta;
