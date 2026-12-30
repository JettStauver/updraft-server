-- Times are milliseconds since 1970. Secrets (tokens, codes) are only ever stored as SHA-256 hashes.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  avatar TEXT,                      -- R2 key
  key_check TEXT,                   -- fingerprint of the account key, which itself never reaches us
  created INTEGER NOT NULL
);
CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL,
  created INTEGER NOT NULL,
  seen INTEGER NOT NULL
);
CREATE INDEX devices_user ON devices(user_id);
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,         -- base64url
  counter INTEGER NOT NULL,
  transports TEXT NOT NULL,         -- JSON list
  created INTEGER NOT NULL
);
CREATE INDEX passkeys_user ON passkeys(user_id);
-- One sign-in attempt, from opening the page until it succeeds.
CREATE TABLE logins (
  id TEXT PRIMARY KEY,
  email TEXT,                       -- NULL: a passkey attempt
  code_hash TEXT,
  link_hash TEXT UNIQUE,
  tries INTEGER NOT NULL DEFAULT 0,
  app TEXT NOT NULL,                -- JSON { port, state, challenge } of the Updraft that asked
  webauthn TEXT,                    -- passkey challenge
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX logins_email ON logins(email, created);
-- Single-use proofs after a sign-in: 'code' is swapped for a device token, 'enroll' may add one passkey.
CREATE TABLE grants (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  challenge TEXT,
  expires INTEGER NOT NULL
);
-- Synced data, encrypted on the device. One row per kind; version goes up by one with each upload.
CREATE TABLE blobs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (user_id, name)
);
