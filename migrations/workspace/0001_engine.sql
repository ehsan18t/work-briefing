-- The local engine's schema (core/db.py), as WorkspaceDB creates it on an empty database.
CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    project TEXT NOT NULL DEFAULT 'General',
    origin TEXT NOT NULL DEFAULT 'other',
    category TEXT NOT NULL DEFAULT 'action',
    status TEXT NOT NULL DEFAULT 'open',
    priority TEXT NOT NULL DEFAULT 'medium',
    due_date TEXT,
    requester TEXT,
    notes TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL DEFAULT '',
    sources_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    kind TEXT NOT NULL DEFAULT 'task',
    source_id TEXT,
    link TEXT NOT NULL DEFAULT '',
    refs_json TEXT NOT NULL DEFAULT '[]',
    waiting_on_me TEXT NOT NULL DEFAULT '',
    impact TEXT NOT NULL DEFAULT 'none',
    due_quote TEXT NOT NULL DEFAULT '',
    first_seen TEXT NOT NULL DEFAULT '',
    last_activity TEXT NOT NULL DEFAULT '',
    user_title INTEGER NOT NULL DEFAULT 0,
    facts_json TEXT NOT NULL DEFAULT '{}',
    closed_by TEXT NOT NULL DEFAULT '',
    closed_token TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_completed_at ON tasks(completed_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_source_id ON tasks(source_id) WHERE source_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS raw_items (
    source_key TEXT PRIMARY KEY,
    source_type TEXT NOT NULL,
    thread_id TEXT,
    container TEXT,
    item_timestamp TEXT NOT NULL,
    modified_token TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    processed INTEGER NOT NULL DEFAULT 0,
    exported_batch_id TEXT,
    fetched_at TEXT NOT NULL,
    queued INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_raw_processed ON raw_items(processed);
CREATE INDEX IF NOT EXISTS idx_raw_batch ON raw_items(exported_batch_id);
CREATE INDEX IF NOT EXISTS idx_raw_thread ON raw_items(source_type, thread_id, item_timestamp);
CREATE TABLE IF NOT EXISTS transcripts (
    file_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    modified_time TEXT NOT NULL,
    raw_markdown TEXT NOT NULL,
    extracted_yaml TEXT,
    status TEXT NOT NULL DEFAULT 'pending_extraction',
    skip_reason TEXT NOT NULL DEFAULT '',
    exported_batch_id TEXT,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transcripts_status ON transcripts(status);
CREATE TABLE IF NOT EXISTS batches (
    id TEXT PRIMARY KEY,
    aliases_json TEXT NOT NULL,
    versions_json TEXT NOT NULL,
    needs_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    who TEXT NOT NULL DEFAULT '',
    due TEXT,
    link TEXT NOT NULL DEFAULT '',
    sources_json TEXT NOT NULL DEFAULT '[]',
    first_seen TEXT NOT NULL,
    closed_at TEXT
);
CREATE TABLE IF NOT EXISTS details (
    ref TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    parent TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pages (
    path TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    lines_json TEXT NOT NULL,
    rendered_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS patch_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id TEXT,
    applied_at TEXT NOT NULL,
    backup_path TEXT NOT NULL,
    patch_yaml TEXT NOT NULL,
    summary_json TEXT NOT NULL
);
INSERT OR IGNORE INTO sync_state(key, value) VALUES ('next_task_seq', '1');
