-- Anonymous totals from who said yes (POST /v1/telemetry). Reports are added up and not kept: no ids, addresses or accounts.
CREATE TABLE telemetry_days (
  day TEXT NOT NULL, platform TEXT NOT NULL, version TEXT NOT NULL, mode TEXT NOT NULL,
  computers INTEGER NOT NULL,      -- used Updraft that day
  first_of_month INTEGER NOT NULL, -- for the first time that month; summed over a month: monthly users
  PRIMARY KEY (day, platform, version, mode)
) WITHOUT ROWID;
CREATE TABLE telemetry_use (
  day TEXT NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL, -- effort '': unknown, or a helper on another model
  sessions INTEGER NOT NULL, turns INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
  PRIMARY KEY (day, harness, model, effort)
) WITHOUT ROWID;
