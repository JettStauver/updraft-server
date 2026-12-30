-- Phones that want notifications. push_token: Apple's address for that phone; push_wants: JSON list of kinds (ask, claude, done, reset).
ALTER TABLE devices ADD COLUMN push_token TEXT;
ALTER TABLE devices ADD COLUMN push_wants TEXT NOT NULL DEFAULT '[]';
ALTER TABLE devices ADD COLUMN push_test INTEGER NOT NULL DEFAULT 0; -- a development build: Apple has a separate address for those
