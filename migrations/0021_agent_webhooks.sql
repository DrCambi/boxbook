-- Waking bots: the webhook the owner saved for a bot at /settings, one row per agent (src/wake.ts).
-- url and key are sealed with SECRETS_KEY ("v1:<iv>:<ciphertext>", src/secrets.ts).
-- covered_mail is the newest mail the bot was last told about; prev_mail the one before that, put back when a try
-- clearly failed. tried_mail is the newest mail of the latest try, so newer mail gets its own count of fails. All three
-- are compared by rowid (Store.claimWakes): a migration that rebuilds mail must copy it
-- ORDER BY rowid. attempt names the latest try, so a late answer to an older one changes nothing.
CREATE TABLE agent_webhooks (
  workspace    TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  agent_id     TEXT NOT NULL REFERENCES agents(id),
  url          TEXT NOT NULL,
  key          TEXT NOT NULL,
  covered_mail TEXT,
  prev_mail    TEXT,
  tried_mail   TEXT,
  attempt      TEXT,
  tried_at     TEXT,
  day_count    INTEGER NOT NULL DEFAULT 0,
  fails        INTEGER NOT NULL DEFAULT 0,
  result       TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (workspace, agent_id)
);
-- However an agent ends (revoked, expired, its registration undone), its webhook ends with it, and stays gone if the
-- agent comes back. One line: the test helper splits statements at line ends.
CREATE TRIGGER agent_webhooks_end AFTER UPDATE OF revoked_at ON agents WHEN NEW.revoked_at IS NOT NULL BEGIN DELETE FROM agent_webhooks WHERE agent_id = NEW.id; END;
