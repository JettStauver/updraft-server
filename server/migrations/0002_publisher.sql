-- May publish new versions of Updraft. Set by hand: UPDATE users SET publisher = 1 WHERE email = '...'
ALTER TABLE users ADD COLUMN publisher INTEGER NOT NULL DEFAULT 0;
