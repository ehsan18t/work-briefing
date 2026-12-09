-- Hosted additions: personal plans, revisions, history, settings, runs and the Google connection.
ALTER TABLE tasks ADD COLUMN planned_date TEXT;
ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN created_by TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_tasks_planned ON tasks(planned_date);
CREATE TABLE IF NOT EXISTS task_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    changes_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_task_history_task ON task_history(task_id, id);
CREATE TABLE IF NOT EXISTS operations (
    op_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS discovered_options (
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    found_at TEXT NOT NULL,
    run_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (kind, value)
);
CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    trigger TEXT NOT NULL,
    state TEXT NOT NULL,
    debug INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    dispatched_at TEXT,
    claimed_at TEXT,
    heartbeat_at TEXT,
    finished_at TEXT,
    claim_gen INTEGER NOT NULL DEFAULT 0,
    gh_run_id TEXT,
    gh_run_url TEXT,
    problem TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT '',
    sources_json TEXT NOT NULL DEFAULT '{}',
    counts_json TEXT NOT NULL DEFAULT '{}',
    job_version INTEGER
);
CREATE INDEX IF NOT EXISTS idx_runs_state ON runs(state, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at);
CREATE TABLE IF NOT EXISTS google_connection (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    refresh_token_enc TEXT,
    scopes TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    generation INTEGER NOT NULL DEFAULT 0,
    connected_at TEXT,
    status TEXT NOT NULL DEFAULT 'disconnected'
);
INSERT OR IGNORE INTO google_connection(id) VALUES (1);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta(key, value) VALUES ('min_job_version', '1');
