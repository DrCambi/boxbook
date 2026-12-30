-- agent_mode: light | standard | signed | strict. What was called standard (no key asked) is now light,
-- and standard is a new mode between light and signed: a key for the heavy actions only (archive, undo,
-- the overview, a playbook save). Existing workspaces keep the behavior they had.
UPDATE workspaces SET agent_mode = 'light' WHERE agent_mode = 'standard';
