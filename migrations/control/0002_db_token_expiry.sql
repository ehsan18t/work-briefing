-- Database tokens revealed to runners now expire; the website warns before they do.
ALTER TABLE users ADD COLUMN db_token_expires TEXT NOT NULL DEFAULT '';
