-- A short private log per run: stage lines and trouble only (jobs/refresh.py RunLog).
-- It lives in the user's own database, never in the public Actions log.
ALTER TABLE runs ADD COLUMN log TEXT NOT NULL DEFAULT '';
