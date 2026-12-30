-- For a server people run themselves (server/self-host). There, users.email holds the name someone was invited with.
ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0;
-- A machine is somebody too, with an account and key of its own, so nothing in it opens its owner's account. machine: its id; owner: whose it is.
ALTER TABLE users ADD COLUMN machine TEXT;
ALTER TABLE users ADD COLUMN owner TEXT;
CREATE INDEX users_owner ON users(owner);
-- Sign-in keys: the server only has the public half.
CREATE TABLE keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL UNIQUE,  -- Ed25519, base64url
  created INTEGER NOT NULL,
  used INTEGER
);
CREATE INDEX keys_user ON keys(user_id);
