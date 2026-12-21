-- Informational runner mirror only. Legacy rows retain their pre-upgrade behavior.
-- An app-managed queue writer must explicitly set sources_only in the absence of an admitted AI plan.
-- No workspace column is a grant. Admission/dispatch decisions belong in the control DB.
ALTER TABLE runs ADD COLUMN ai_mode TEXT NOT NULL DEFAULT 'legacy'
    CHECK(ai_mode IN ('legacy','sources_only','transcripts_only','full'));
