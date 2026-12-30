-- "Haven't talked to" nudges. last_contact_at is the latest boxbook_log on the contact;
-- followup_days overrides the role default from FOLLOWUP_DEFAULTS (NULL = default, 0 = never nudge).
ALTER TABLE contacts ADD COLUMN last_contact_at TEXT;
ALTER TABLE contacts ADD COLUMN followup_days INTEGER;
UPDATE contacts SET last_contact_at = (
  SELECT MAX(n.occurred_at) FROM notes n WHERE n.contact_id = contacts.id AND n.archived_at IS NULL
);
