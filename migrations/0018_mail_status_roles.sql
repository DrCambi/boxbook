-- Mail status: a copy can be marked as being worked on, or failed. result_of is the message a result reply closes.
ALTER TABLE mail ADD COLUMN working_at TEXT;
ALTER TABLE mail ADD COLUMN failed_at TEXT;
ALTER TABLE mail ADD COLUMN result_of TEXT;
-- One delivered result per closed message and worker: a retried or racing `done` can't answer twice.
-- The worker is a mailbox: every signed-in person (`owner:<email>`) answers as the one `owner` mailbox.
CREATE UNIQUE INDEX mail_one_result ON mail(workspace, result_of, (CASE WHEN substr(from_agent, 1, 6) = 'owner:' THEN 'owner' ELSE from_agent END))
  WHERE result_of IS NOT NULL AND archived_at IS NULL;
-- Agent roles: a job title from a fixed list; unconfirmed until the owner confirms it at /settings.
ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT '';
ALTER TABLE agents ADD COLUMN role_confirmed_at TEXT;
-- Availability the agent chooses: available (free for a job) or questions (will answer, takes no work).
-- busy and offline are worked out, never stored.
ALTER TABLE agents ADD COLUMN availability TEXT NOT NULL DEFAULT 'available';
