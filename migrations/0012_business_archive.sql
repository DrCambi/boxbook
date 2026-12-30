-- Businesses can be archived (soft-deleted) like everything else, so undoing a business an agent
-- added archives it instead of deleting it. Saving it again brings it back.
ALTER TABLE businesses ADD COLUMN archived_at TEXT;
