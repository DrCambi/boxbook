-- Deal numbers on boxes. price is in dollars (or a rate, when price_label says so, e.g. "PPA rate");
-- commission_pct is a percent (2.5 = 2.5%); close_date is a local YYYY-MM-DD date.
ALTER TABLE boxes ADD COLUMN address TEXT;
ALTER TABLE boxes ADD COLUMN price REAL;
ALTER TABLE boxes ADD COLUMN price_label TEXT;
ALTER TABLE boxes ADD COLUMN commission_pct REAL;
ALTER TABLE boxes ADD COLUMN commission_amount REAL;
ALTER TABLE boxes ADD COLUMN close_date TEXT;
ALTER TABLE boxes ADD COLUMN system_kw REAL;
ALTER TABLE boxes ADD COLUMN value_notes TEXT;
