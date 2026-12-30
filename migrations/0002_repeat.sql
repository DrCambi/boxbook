-- Repeating tasks: daily, weekly, monthly, yearly, or "every N days|weeks|months".
-- Marking a repeating task done creates the next occurrence (boxbook_task); cancelling ends the series.
ALTER TABLE tasks ADD COLUMN repeat TEXT;
