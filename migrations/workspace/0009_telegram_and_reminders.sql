-- Telegram connection, timed reminders, notification deduplication, and calendar index for 1-minute cron.
CREATE TABLE IF NOT EXISTS telegram_connection (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    chat_id TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    first_name TEXT NOT NULL DEFAULT '',
    linked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reminders (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    task_id TEXT,
    remind_at TEXT NOT NULL,
    repeat_rule TEXT NOT NULL DEFAULT '',
    sent_at TEXT,
    done_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(done_at, sent_at, remind_at);

CREATE TABLE IF NOT EXISTS notification_log (
    dedup_key TEXT PRIMARY KEY,
    sent_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_raw_type_time ON raw_items(source_type, item_timestamp);
