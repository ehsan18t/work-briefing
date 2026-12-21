-- A Workspace-side exclusion and write fence only. Nothing here authorizes a provider.
-- Populate enrollment only after the owner opted in and all active legacy jobs were drained.
CREATE TABLE ai_hosted_workspace_enrollment(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),owner_id TEXT NOT NULL,workspace_id TEXT NOT NULL,
  UNIQUE(owner_id,workspace_id)
);
CREATE TABLE ai_hosted_workspace_slot(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), owner_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
  consent_id TEXT NOT NULL UNIQUE,run_id TEXT UNIQUE,nonce TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL DEFAULT 'transcripts_only' CHECK(mode='transcripts_only'),
  dispatch_generation INTEGER NOT NULL DEFAULT 0 CHECK(dispatch_generation>=0),
  claim_generation INTEGER NOT NULL DEFAULT 0 CHECK(claim_generation>=0),
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1)),
  FOREIGN KEY(owner_id,workspace_id) REFERENCES ai_hosted_workspace_enrollment(owner_id,workspace_id),
  CHECK(claim_generation=0 OR (run_id IS NOT NULL AND dispatch_generation>0))
);
CREATE TRIGGER ai_hosted_enroll_drain BEFORE INSERT ON ai_hosted_workspace_enrollment
WHEN EXISTS(SELECT 1 FROM runs WHERE state IN ('queued','dispatched','running'))
BEGIN SELECT RAISE(ABORT,'Active refresh prevents enrollment'); END;
CREATE TRIGGER ai_hosted_slot_excludes_active BEFORE INSERT ON ai_hosted_workspace_slot
WHEN EXISTS(SELECT 1 FROM runs WHERE state IN ('queued','dispatched','running'))
BEGIN SELECT RAISE(ABORT,'Active refresh prevents hosted slot'); END;
CREATE TRIGGER ai_hosted_excludes_legacy_insert BEFORE INSERT ON runs
WHEN NEW.state IN ('queued','dispatched','running') AND (EXISTS(SELECT 1 FROM ai_hosted_workspace_slot)
  OR (NEW.ai_mode<>'sources_only' AND EXISTS(SELECT 1 FROM ai_hosted_workspace_enrollment)))
BEGIN SELECT RAISE(ABORT,'Hosted enrollment or active slot prevents refresh'); END;
CREATE TRIGGER ai_hosted_excludes_legacy_update BEFORE UPDATE OF state,ai_mode ON runs
WHEN NEW.state IN ('queued','dispatched','running') AND (EXISTS(SELECT 1 FROM ai_hosted_workspace_slot)
  OR (NEW.ai_mode<>'sources_only' AND EXISTS(SELECT 1 FROM ai_hosted_workspace_enrollment)))
BEGIN SELECT RAISE(ABORT,'Hosted enrollment or active slot prevents refresh'); END;
