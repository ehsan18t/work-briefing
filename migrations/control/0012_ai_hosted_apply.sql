-- One-shot apply covenant. No automatic expiry, deletion, TTL steal or retry.
-- A Control permit may precede an unknown Workspace COMMIT; only a verified signed
-- receipt or an independent Workspace writer barrier on the cancelled slot closes it.
CREATE TABLE ai_hosted_apply_permits (
 attempt_id TEXT PRIMARY KEY REFERENCES ai_hosted_transcript_attempts(attempt_id),
 run_id TEXT NOT NULL UNIQUE REFERENCES ai_hosted_intents(run_id),
 nonce TEXT NOT NULL UNIQUE,
 source_body_sha TEXT NOT NULL CHECK(length(source_body_sha)=64),
 until_ms INTEGER NOT NULL CHECK(until_ms>0),
 state TEXT NOT NULL CHECK(state IN ('pending','proved','barrier'))
);

-- These existing Control writers must not report a completed disconnect, provenance change,
-- or authorization replacement past an unresolved Workspace write. Explicit owner cancellation
-- remains legal and forms the Workspace writer barrier. Use it before a blocked configuration change.
CREATE TRIGGER ai_apply_fence_ai_runtime_workspaces_update BEFORE UPDATE ON ai_runtime_workspaces
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_runtime_workspaces_delete BEFORE DELETE ON ai_runtime_workspaces
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_hosted_installations_update BEFORE UPDATE ON ai_hosted_installations
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_hosted_installations_delete BEFORE DELETE ON ai_hosted_installations
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_transcript_owner_heads_update BEFORE UPDATE ON ai_transcript_owner_heads
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_transcript_owner_heads_delete BEFORE DELETE ON ai_transcript_owner_heads
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_preview_authority_heads_update BEFORE UPDATE ON ai_preview_authority_heads
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.workspace_id,i.source_id)=(OLD.workspace_id,OLD.source_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_preview_authority_heads_delete BEFORE DELETE ON ai_preview_authority_heads
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.workspace_id,i.source_id)=(OLD.workspace_id,OLD.source_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_verified_transcripts_update BEFORE UPDATE ON ai_verified_transcripts
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.workspace_id,i.source_id)=(OLD.workspace_id,OLD.source_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_verified_transcripts_delete BEFORE DELETE ON ai_verified_transcripts
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.workspace_id,i.source_id)=(OLD.workspace_id,OLD.source_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_hosted_route_bounds_update BEFORE UPDATE ON ai_hosted_route_bounds
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(OLD.owner_id,OLD.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_hosted_route_bounds_delete BEFORE DELETE ON ai_hosted_route_bounds
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(OLD.owner_id,OLD.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_runtime_approvals_update BEFORE UPDATE ON ai_runtime_approvals
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(OLD.owner_id,OLD.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_runtime_approvals_delete BEFORE DELETE ON ai_runtime_approvals
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(OLD.owner_id,OLD.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_credentials_update BEFORE UPDATE ON ai_credentials
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(OLD.user_id,OLD.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_credentials_delete BEFORE DELETE ON ai_credentials
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(OLD.user_id,OLD.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_connections_update BEFORE UPDATE ON ai_connections
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(OLD.user_id,OLD.id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE TRIGGER ai_apply_fence_ai_connections_delete BEFORE DELETE ON ai_connections
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(OLD.user_id,OLD.id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_runtime_workspaces_insert BEFORE INSERT ON ai_runtime_workspaces
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_hosted_installations_insert BEFORE INSERT ON ai_hosted_installations
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_transcript_owner_heads_insert BEFORE INSERT ON ai_transcript_owner_heads
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND i.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_preview_authority_heads_insert BEFORE INSERT ON ai_preview_authority_heads
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.workspace_id,i.source_id)=(NEW.workspace_id,NEW.source_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_verified_transcripts_insert BEFORE INSERT ON ai_verified_transcripts
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.workspace_id,i.source_id)=(NEW.workspace_id,NEW.source_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_hosted_route_bounds_insert BEFORE INSERT ON ai_hosted_route_bounds
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(NEW.owner_id,NEW.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_runtime_approvals_insert BEFORE INSERT ON ai_runtime_approvals
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(NEW.owner_id,NEW.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_credentials_insert BEFORE INSERT ON ai_credentials
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(NEW.user_id,NEW.connection_id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;

CREATE TRIGGER ai_apply_fence_ai_connections_insert BEFORE INSERT ON ai_connections
WHEN EXISTS(SELECT 1 FROM ai_hosted_apply_permits p JOIN ai_hosted_intents i USING(run_id) JOIN ai_runtime_attempts a USING(attempt_id)
 WHERE p.state='pending' AND (i.owner_id,a.connection_id)=(NEW.user_id,NEW.id))
BEGIN SELECT RAISE(ABORT,'Reconcile or cancel the pending hosted apply first'); END;
CREATE INDEX ai_hosted_attempt_source_plan ON ai_hosted_transcript_attempts(source_id,source_revision,plan_id);
