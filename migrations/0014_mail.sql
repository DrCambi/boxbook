CREATE TABLE mail (id TEXT PRIMARY KEY, workspace TEXT NOT NULL REFERENCES workspaces(slug) ON UPDATE CASCADE, thread_id TEXT NOT NULL, message_id TEXT NOT NULL, to_agent TEXT NOT NULL, from_agent TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, reply_to TEXT, box TEXT, created_at TEXT NOT NULL, read_at TEXT, done_at TEXT, archived_at TEXT);
CREATE INDEX mail_box ON mail(workspace, to_agent, read_at);
CREATE INDEX mail_thread ON mail(workspace, thread_id, created_at);
