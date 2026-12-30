-- Expand workspace_secrets allowed names for Discord webhook and Twilio SMS channels.
CREATE TABLE workspace_secrets_new (
  workspace  TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE,
  name       TEXT NOT NULL CHECK (name IN (
    'telegram_bot_token', 'telegram_chat_id',
    'resend_api_key', 'reminder_email_to', 'reminder_email_from',
    'discord_webhook_url',
    'twilio_account_sid', 'twilio_auth_token', 'twilio_from', 'twilio_to'
  )),
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (workspace, name)
);

INSERT INTO workspace_secrets_new (workspace, name, value, updated_at)
  SELECT workspace, name, value, updated_at FROM workspace_secrets;

DROP TABLE workspace_secrets;

ALTER TABLE workspace_secrets_new RENAME TO workspace_secrets;
