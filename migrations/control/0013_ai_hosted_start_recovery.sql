-- Inert owner abandonment markers. An exact provisional consent cannot queue after a marker
-- commits, even if the pre-interruption Worker resumes later. Keep the marker until that consent
-- cannot be used by any retained retry (no automatic expiry).
CREATE TABLE ai_hosted_start_fences(
    owner_id TEXT NOT NULL REFERENCES users(id),
    workspace_id TEXT NOT NULL REFERENCES ai_runtime_workspaces(workspace_id),
    consent_id TEXT NOT NULL,
    PRIMARY KEY(owner_id,workspace_id,consent_id)
);
CREATE TRIGGER ai_hosted_start_cannot_requeue_abandoned BEFORE INSERT ON ai_hosted_intents
WHEN EXISTS(SELECT 1 FROM ai_hosted_start_fences WHERE (owner_id,workspace_id,consent_id)=(NEW.owner_id,NEW.workspace_id,NEW.consent_id))
BEGIN SELECT RAISE(ABORT,'Hosted start abandoned'); END;
