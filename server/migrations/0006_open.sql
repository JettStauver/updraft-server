-- The open API (website/public/api.html): what a computer lets a key read over the internet. hash: of the key, which we never keep.
-- data: JSON with only the parts that key may read. Not encrypted: whoever has the key reads it as plain JSON.
CREATE TABLE open_keys (
  hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX open_keys_device ON open_keys(device_id);
