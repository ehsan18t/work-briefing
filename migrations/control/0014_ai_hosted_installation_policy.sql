-- Empty, Worker-only, external operator-created evidence. SHA-256 pins the exact text independently
-- in deployment configuration; application APIs, tenants, jobs and presets cannot enroll or edit.
-- A durable Control fence is acquired before the external workspace-wide token rotation.
-- A timed-out response leaves the fence pending; never infer that the old delegation survived.
CREATE TABLE ai_hosted_database_rotation(
  owner_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),
  generation INTEGER NOT NULL CHECK(generation>0),
  nonce TEXT NOT NULL,
  pending INTEGER NOT NULL CHECK(pending IN (0,1))
);
CREATE TABLE ai_hosted_installation_policy(
  digest TEXT PRIMARY KEY NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  owner_id TEXT NOT NULL REFERENCES users(id), workspace_id TEXT NOT NULL REFERENCES ai_runtime_workspaces(workspace_id),
  generation INTEGER NOT NULL CHECK(generation>0),
  evidence_json TEXT NOT NULL CHECK(length(evidence_json) BETWEEN 2 AND 65536 AND json_valid(evidence_json)),
  UNIQUE(workspace_id,generation)
);
-- Prevent staging while rotate may be in flight, and invalidate pre-rotation preparation.
-- Capturing the generation is not attestation of a credential; reissue and independently
-- verify the scoped capability at that generation before preparing its evidence.
CREATE TRIGGER ai_hosted_policy_rotation_fence BEFORE INSERT ON ai_hosted_installation_policy
WHEN CAST(json_extract(NEW.evidence_json,'$.workspaceTokenGeneration') AS INTEGER)
 IS NOT COALESCE((SELECT generation FROM ai_hosted_database_rotation WHERE owner_id=NEW.owner_id),0)
 OR json_type(NEW.evidence_json,'$.workspaceTokenGeneration') IS NOT 'integer'
 OR EXISTS(SELECT 1 FROM users u JOIN users z ON lower(u.db_name)=lower(z.db_name) AND u.id<>z.id WHERE u.id=NEW.owner_id)
 OR EXISTS(SELECT 1 FROM ai_hosted_database_rotation WHERE owner_id=NEW.owner_id AND pending=1)
BEGIN SELECT RAISE(ABORT,'Database delegation rotation must be settled and independently attested'); END;
-- An observed Control selection is rechecked against the independently pinned, immutable evidence.
-- Reject edits and replacement: revocation advances existing workspace and installation fences.
CREATE TRIGGER ai_hosted_policy_no_update BEFORE UPDATE ON ai_hosted_installation_policy
BEGIN SELECT RAISE(ABORT,'Hosted installation evidence is immutable'); END;
CREATE TRIGGER ai_hosted_policy_no_delete BEFORE DELETE ON ai_hosted_installation_policy
BEGIN SELECT RAISE(ABORT,'Preserve hosted installation evidence'); END;
CREATE TRIGGER ai_hosted_policy_no_replace BEFORE INSERT ON ai_hosted_installation_policy
WHEN EXISTS(SELECT 1 FROM ai_hosted_installation_policy WHERE digest=NEW.digest OR (workspace_id,generation)=(NEW.workspace_id,NEW.generation))
BEGIN SELECT RAISE(ABORT,'Use a new hosted installation generation'); END;

CREATE TABLE ai_hosted_installation_activations(
  digest TEXT PRIMARY KEY NOT NULL REFERENCES ai_hosted_installation_policy(digest)
);
CREATE TRIGGER ai_hosted_activation_no_update BEFORE UPDATE ON ai_hosted_installation_activations
BEGIN SELECT RAISE(ABORT,'Activation history is immutable'); END;
CREATE TRIGGER ai_hosted_activation_no_delete BEFORE DELETE ON ai_hosted_installation_activations
BEGIN SELECT RAISE(ABORT,'Preserve activation history'); END;
-- Never reactivate old approved evidence by reusing authorization/installation generations.
CREATE TRIGGER ai_hosted_attested_generation BEFORE UPDATE ON ai_hosted_installations
WHEN EXISTS(SELECT 1 FROM ai_hosted_installation_policy WHERE workspace_id=OLD.workspace_id)
 AND (NEW.workspace_id<>OLD.workspace_id OR NEW.generation<=OLD.generation)
BEGIN SELECT RAISE(ABORT,'Advance hosted installation generation'); END;
CREATE TRIGGER ai_hosted_attested_no_delete BEFORE DELETE ON ai_hosted_installations
WHEN EXISTS(SELECT 1 FROM ai_hosted_installation_policy WHERE workspace_id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Revoke using a new generation'); END;
CREATE TRIGGER ai_hosted_attested_no_replace BEFORE INSERT ON ai_hosted_installations
WHEN EXISTS(SELECT 1 FROM ai_hosted_installations n JOIN ai_hosted_installation_policy e USING(workspace_id) WHERE n.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT,'Use a new hosted installation generation'); END;

CREATE TRIGGER ai_hosted_attested_workspace_generation BEFORE UPDATE ON ai_runtime_workspaces
WHEN EXISTS(SELECT 1 FROM ai_hosted_installation_policy WHERE workspace_id=OLD.workspace_id)
 AND (NEW.workspace_id<>OLD.workspace_id OR NEW.owner_id<>OLD.owner_id OR NEW.authorization_generation<OLD.authorization_generation OR (NEW.enabled<>OLD.enabled AND NEW.authorization_generation<=OLD.authorization_generation))
BEGIN SELECT RAISE(ABORT,'Advance the hosted workspace generation'); END;
CREATE TRIGGER ai_hosted_attested_workspace_no_delete BEFORE DELETE ON ai_runtime_workspaces
WHEN EXISTS(SELECT 1 FROM ai_hosted_installation_policy WHERE workspace_id=OLD.workspace_id)
BEGIN SELECT RAISE(ABORT,'Revoke using a new workspace generation'); END;
CREATE TRIGGER ai_hosted_attested_workspace_no_replace BEFORE INSERT ON ai_runtime_workspaces
WHEN EXISTS(SELECT 1 FROM ai_runtime_workspaces w JOIN ai_hosted_installation_policy e USING(workspace_id) WHERE w.workspace_id=NEW.workspace_id)
BEGIN SELECT RAISE(ABORT,'Preserve workspace authorization generation'); END;

-- From enrollment onwards the owner-to-database link is immutable. New/edited directory
-- endpoints remain canonical; equivalent libsql/HTTPS aliases cannot create another tenant.
CREATE TRIGGER ai_hosted_directory_update BEFORE UPDATE OF db_url,id ON users
WHEN (NEW.db_url<>OLD.db_url OR NEW.id<>OLD.id) AND EXISTS(SELECT 1 FROM ai_hosted_installation_policy)
 AND (EXISTS(SELECT 1 FROM ai_hosted_installation_policy e WHERE e.owner_id=OLD.id)
 OR NOT (NEW.db_url GLOB 'https://*.turso.io' OR NEW.db_url GLOB 'libsql://*.turso.io')
 OR substr(NEW.db_url,instr(NEW.db_url,'://')+3) GLOB '*[^a-z0-9.-]*'
 OR instr(substr(NEW.db_url,instr(NEW.db_url,'://')+3),'..')>0
 OR EXISTS(SELECT 1 FROM ai_hosted_installation_policy e JOIN users u ON u.id=e.owner_id WHERE u.id=NEW.id OR replace(u.db_url,'libsql://','https://')=replace(NEW.db_url,'libsql://','https://')))
BEGIN SELECT RAISE(ABORT,'Preserve unique hosted database identity'); END;
CREATE TRIGGER ai_hosted_directory_insert BEFORE INSERT ON users
WHEN EXISTS(SELECT 1 FROM ai_hosted_installation_policy)
 AND (NOT (NEW.db_url GLOB 'https://*.turso.io' OR NEW.db_url GLOB 'libsql://*.turso.io')
 OR substr(NEW.db_url,instr(NEW.db_url,'://')+3) GLOB '*[^a-z0-9.-]*'
 OR instr(substr(NEW.db_url,instr(NEW.db_url,'://')+3),'..')>0
 OR EXISTS(SELECT 1 FROM ai_hosted_installation_policy e JOIN users u ON u.id=e.owner_id WHERE u.id=NEW.id
 OR u.email=NEW.email OR lower(u.db_name)=lower(NEW.db_name) OR u.google_sub=NEW.google_sub OR replace(u.db_url,'libsql://','https://')=replace(NEW.db_url,'libsql://','https://')))
BEGIN SELECT RAISE(ABORT,'Preserve unique hosted database identity'); END;
CREATE TRIGGER ai_hosted_directory_delete BEFORE DELETE ON users
WHEN EXISTS(SELECT 1 FROM ai_hosted_installation_policy e WHERE e.owner_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'Preserve installed hosted directory record'); END;

CREATE TRIGGER ai_hosted_directory_unique_owner BEFORE UPDATE OF email,google_sub,db_name ON users
WHEN EXISTS(SELECT 1 FROM ai_hosted_installation_policy e JOIN users u ON u.id=e.owner_id
 WHERE (u.id=OLD.id AND NEW.db_name<>OLD.db_name)
 OR (u.id<>OLD.id AND (u.email=NEW.email OR u.google_sub=NEW.google_sub OR lower(u.db_name)=lower(NEW.db_name))))
BEGIN SELECT RAISE(ABORT,'Preserve installed hosted owner record'); END;
