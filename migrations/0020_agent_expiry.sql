-- Temporary agents: an agent may register with a lifetime. NULL means it never expires.
-- Once the time passes the agent counts as revoked: its key stops, and its address can be registered again.
ALTER TABLE agents ADD COLUMN expires_at TEXT;
