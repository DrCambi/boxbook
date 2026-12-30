-- Boxbook core schema.
-- Conventions:
--   * ids are prefixed text ids (box_..., con_..., tsk_...), slugs are human handles ("27-linden-ave").
--   * timestamps are UTC ISO-8601 strings.
--   * nothing is hard-deleted by tools: archived_at marks soft deletes.
--   * external systems (Gmail, Outlook, Calendar, Dropbox) are LINKED by id, never copied.
--   * no FTS5 virtual tables yet: they break `wrangler d1 export` (workers-sdk#6305).

CREATE TABLE businesses (
  slug        TEXT PRIMARY KEY,          -- "acme-realty", "green-yard"
  name        TEXT NOT NULL,
  summary     TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE contacts (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'other'
              CHECK (role IN ('customer','vendor','coworker','partner','lead','other')),
  company     TEXT,
  email       TEXT,
  phone       TEXT,
  business    TEXT REFERENCES businesses(slug),
  tags        TEXT NOT NULL DEFAULT '[]',   -- JSON array of strings
  summary     TEXT,                         -- one line, shown in lists
  body        TEXT NOT NULL DEFAULT '',     -- markdown profile
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT
);
CREATE INDEX contacts_role ON contacts(role) WHERE archived_at IS NULL;
CREATE INDEX contacts_business ON contacts(business) WHERE archived_at IS NULL;
CREATE INDEX contacts_email ON contacts(email);

-- A "box" is any compartment of work: a listing, a campaign mailer, a solar job, a deal.
CREATE TABLE boxes (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  business    TEXT REFERENCES businesses(slug),
  kind        TEXT NOT NULL DEFAULT 'project', -- free text: listing, campaign, solar-job, deal, admin...
  status      TEXT NOT NULL DEFAULT 'active',  -- free text; conventional: lead, active, waiting, on-hold, done
  priority    INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3), -- 1 high, 3 low
  summary     TEXT,                             -- one line, shown in lists
  next_step   TEXT,
  due_at      TEXT,
  body        TEXT NOT NULL DEFAULT '',         -- markdown brief
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT
);
CREATE INDEX boxes_status ON boxes(status) WHERE archived_at IS NULL;
CREATE INDEX boxes_business ON boxes(business) WHERE archived_at IS NULL;

CREATE TABLE box_contacts (
  box_id      TEXT NOT NULL REFERENCES boxes(id),
  contact_id  TEXT NOT NULL REFERENCES contacts(id),
  relation    TEXT NOT NULL DEFAULT 'involved', -- seller, buyer, attorney, installer...
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (box_id, contact_id, relation)
);
CREATE INDEX box_contacts_contact ON box_contacts(contact_id);

-- Pointers into systems Boxbook does not own. Fetch live through the agent's own connectors.
CREATE TABLE links (
  id          TEXT PRIMARY KEY,
  box_id      TEXT REFERENCES boxes(id),
  contact_id  TEXT REFERENCES contacts(id),
  kind        TEXT NOT NULL, -- gmail_thread, outlook_thread, gcal_event, outlook_event, dropbox, gdrive, url, other
  ref         TEXT NOT NULL, -- thread id / event id / path / URL
  title       TEXT,
  summary     TEXT,          -- short agent-written summary, NOT raw content
  checked_at  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT,
  CHECK (box_id IS NOT NULL OR contact_id IS NOT NULL)
);
CREATE UNIQUE INDEX links_unique ON links(kind, ref, IFNULL(box_id,''), IFNULL(contact_id,''));
CREATE INDEX links_box ON links(box_id);
CREATE INDEX links_contact ON links(contact_id);

-- Activity log: calls, meetings, decisions, email summaries.
CREATE TABLE notes (
  id          TEXT PRIMARY KEY,
  box_id      TEXT REFERENCES boxes(id),
  contact_id  TEXT REFERENCES contacts(id),
  body        TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'chat', -- chat, call, email, meeting, text, system
  external    INTEGER NOT NULL DEFAULT 0,   -- 1 = derived from third-party content; returned fenced as untrusted
  occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT,
  CHECK (box_id IS NOT NULL OR contact_id IS NOT NULL)
);
CREATE INDEX notes_box ON notes(box_id, occurred_at);
CREATE INDEX notes_contact ON notes(contact_id, occurred_at);

CREATE TABLE tasks (
  id           TEXT PRIMARY KEY,
  box_id       TEXT REFERENCES boxes(id),
  contact_id   TEXT REFERENCES contacts(id),
  title        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','cancelled')),
  due_at       TEXT,
  remind_at    TEXT,
  reminded_at  TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT
);
CREATE INDEX tasks_open_due ON tasks(due_at) WHERE status = 'open';
CREATE INDEX tasks_remind ON tasks(remind_at) WHERE status = 'open' AND reminded_at IS NULL;

-- Free-form documents. "overview" is the AGENTS.md-style brief every agent reads first.
CREATE TABLE docs (
  key         TEXT PRIMARY KEY,
  body        TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO docs (key, body) VALUES ('overview', '# Overview

Replace this with who you are, your businesses, how you like things done, and what is in flight.
Agents read this first on every conversation.');

-- Append-only audit trail of every write. Enables undo and "what changed" questions.
CREATE TABLE events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor       TEXT,   -- OAuth client id
  action      TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  data        TEXT    -- JSON of the change
);
CREATE INDEX events_entity ON events(entity, entity_id);

-- Idempotency keys for create calls (a retried text message must not create duplicates).
CREATE TABLE idempotency (
  key         TEXT PRIMARY KEY,
  result      TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
