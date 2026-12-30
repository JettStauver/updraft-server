-- Simple sync: signing in is enough. key_copy is the account key, encrypted with KEY_SECRET (a Worker secret, never in this database).
-- NULL: extra security, only the user's computers and their recovery key have it.
ALTER TABLE users ADD COLUMN key_copy TEXT;
-- With a key_copy, a computer may change the setup of the others and steer their chats only after one of them said yes.
ALTER TABLE devices ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;
