-- A hosted transcript effect stays separate from the legacy extraction/task pipeline.
-- Workspace rows alone are not authority. The Worker verifies its own signed checkpoint,
-- the effect bytes and the independently frozen accepted Control attempt before acknowledgment.
CREATE TABLE ai_hosted_transcript_effects (
  workspace_id TEXT NOT NULL, unit_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  normalized_yaml TEXT NOT NULL CHECK(length(CAST(normalized_yaml AS BLOB)) BETWEEN 1 AND 32768),
  PRIMARY KEY(workspace_id,unit_id), UNIQUE(workspace_id,attempt_id),
  UNIQUE(workspace_id,unit_id,attempt_id)
);
CREATE TABLE ai_hosted_transcript_receipts (
  workspace_id TEXT NOT NULL, unit_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  identity_json TEXT NOT NULL CHECK(length(CAST(identity_json AS BLOB)) BETWEEN 1 AND 16384),
  effect_sha256 TEXT NOT NULL CHECK(length(effect_sha256)=64),
  key_version INTEGER NOT NULL CHECK(key_version>0),
  mac TEXT NOT NULL CHECK(length(mac)=43),
  PRIMARY KEY(workspace_id,attempt_id), UNIQUE(workspace_id,unit_id),
  FOREIGN KEY(workspace_id,unit_id,attempt_id) REFERENCES ai_hosted_transcript_effects(workspace_id,unit_id,attempt_id)
);
