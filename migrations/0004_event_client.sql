-- Which client made a change ("Claude", "Claude Code", a service token...), for boxbook_history.
-- events.actor stays the Access identity (email, or service:<client id>).
ALTER TABLE events ADD COLUMN client TEXT;
