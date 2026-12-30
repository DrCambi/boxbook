-- Structured contact details. The old single phone becomes phone_cell; email stays.
ALTER TABLE contacts RENAME COLUMN phone TO phone_cell;
ALTER TABLE contacts ADD COLUMN email_alt TEXT;
ALTER TABLE contacts ADD COLUMN phone_office TEXT;
ALTER TABLE contacts ADD COLUMN phone_other TEXT;
ALTER TABLE contacts ADD COLUMN address TEXT;
ALTER TABLE contacts ADD COLUMN website TEXT;
ALTER TABLE contacts ADD COLUMN title TEXT;
ALTER TABLE contacts ADD COLUMN preferred_contact TEXT; -- call | text | email
