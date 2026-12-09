-- The control database: only the Worker reads or writes it.
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    google_sub TEXT UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    db_name TEXT NOT NULL UNIQUE,
    db_url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    job_key_hash TEXT UNIQUE,
    job_key_at TEXT,
    bot_key_hash TEXT UNIQUE,
    bot_key_at TEXT,
    db_token_at TEXT,
    last_scheduled_day TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sessions (
    hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS runners (
    user_id TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    token_enc TEXT NOT NULL,
    token_expires TEXT,
    status TEXT NOT NULL DEFAULT 'ok',
    checked_at TEXT,
    default_branch TEXT NOT NULL DEFAULT 'main'
);
