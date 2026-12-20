-- A v5 runner can read the workspace minimum BEFORE a new run is queued. Fence
-- the actual claim (including stale takeover), not a global setting or last-seen version.
-- Keep each trigger body's semicolon and END on one line for both migration splitters.
ALTER TABLE runs ADD COLUMN source_claim_gen INTEGER;
-- backfill_days becomes the effective window while the job runs (the requested zero may become 30).
ALTER TABLE runs ADD COLUMN source_requested_days INTEGER CHECK(source_requested_days BETWEEN 0 AND 90);
CREATE TRIGGER source_sync_claim_v1 BEFORE UPDATE OF state, claim_gen, job_version, source_claim_gen ON runs
WHEN NEW.state = 'running' AND NEW.ai_mode <> 'legacy' AND
     (NEW.ai_mode <> 'sources_only' OR COALESCE(NEW.job_version, 0) < 6 OR
      NEW.claim_gen <> OLD.claim_gen + 1 OR NEW.source_claim_gen IS NOT NEW.claim_gen)
BEGIN SELECT RAISE(ABORT, 'Unsupported refresh mode or runner version'); END;
CREATE TRIGGER source_sync_frozen_mode_v1 BEFORE UPDATE OF ai_mode, source_requested_days ON runs
WHEN NEW.ai_mode <> OLD.ai_mode OR NEW.source_requested_days IS NOT OLD.source_requested_days
BEGIN SELECT RAISE(ABORT, 'Refresh mode is immutable'); END;
