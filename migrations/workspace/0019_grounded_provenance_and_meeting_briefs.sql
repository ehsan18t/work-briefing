-- Grounded task/note provenance, transcript-to-calendar-series index, and cached pre-meeting briefs.
-- All additions carry non-null defaults so older runners and pre-0019 rollouts degrade gracefully.
ALTER TABLE tasks ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE notes ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE transcripts ADD COLUMN calendar_series_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_transcripts_calendar_series ON transcripts(calendar_series_id);
CREATE TABLE IF NOT EXISTS meeting_briefs (
    brief_key TEXT PRIMARY KEY,
    series_key TEXT NOT NULL DEFAULT '',
    event_key TEXT NOT NULL DEFAULT '',
    input_hash TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'deterministic',
    brief_json TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_meeting_briefs_series ON meeting_briefs(series_key);
CREATE INDEX IF NOT EXISTS idx_meeting_briefs_event ON meeting_briefs(event_key);
