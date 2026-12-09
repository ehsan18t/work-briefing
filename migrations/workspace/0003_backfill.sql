-- Backfill runs and the info category. Jobs older than version 2 cannot read the new settings.
ALTER TABLE runs ADD COLUMN backfill_days INTEGER NOT NULL DEFAULT 0;
UPDATE meta SET value = '2' WHERE key = 'min_job_version' AND CAST(value AS INTEGER) < 2;
