-- Per-agent wake setting (owner-controlled at /settings) and local waker presence/capabilities.
ALTER TABLE agents ADD COLUMN wake_runner TEXT NOT NULL DEFAULT 'claude-code';
ALTER TABLE agents ADD COLUMN waker_runners TEXT;
ALTER TABLE agents ADD COLUMN waker_seen_at TEXT;
