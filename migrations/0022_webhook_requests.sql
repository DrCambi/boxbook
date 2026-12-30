-- A bot's own webhook, waiting for the owner's Approve at /messages (src/webhook-setup.ts): one row per agent.
-- setup is the private half of the lock the bot was last given, good until setup_until and gone once used; asks counts
-- the locks given in `hour`. The other five are the request: url and key are sealed exactly like agent_webhooks', so
-- approving copies them; tail is the end of the address, for the card.
CREATE TABLE webhook_requests (
  workspace    TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  agent_id     TEXT NOT NULL REFERENCES agents(id),
  setup        TEXT,
  setup_until  TEXT NOT NULL,
  hour         TEXT NOT NULL,
  asks         INTEGER NOT NULL DEFAULT 1,
  request_id   TEXT,
  url          TEXT,
  key          TEXT,
  tail         TEXT,
  submitted_at TEXT,
  PRIMARY KEY (workspace, agent_id)
);
-- A new key, a new registration, a revoke or an expiry: what the last holder asked for goes, lock and all. One line:
-- the test helper splits statements at line ends.
CREATE TRIGGER webhook_requests_end AFTER UPDATE OF key_hash, created_at, revoked_at ON agents BEGIN DELETE FROM webhook_requests WHERE agent_id = NEW.id; END;
