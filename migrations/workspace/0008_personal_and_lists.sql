-- Work vs personal task scope, lightweight recurrence, and standalone personal notes/lists.
ALTER TABLE tasks ADD COLUMN scope TEXT NOT NULL DEFAULT 'work';
ALTER TABLE tasks ADD COLUMN repeat_rule TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS personal_notes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_personal_notes_pinned ON personal_notes(pinned DESC, updated_at DESC);
