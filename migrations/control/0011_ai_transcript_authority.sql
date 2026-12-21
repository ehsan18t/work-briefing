-- Worker-only digest records. No existing workspace contents or permissions are adopted.
CREATE TABLE ai_transcript_owner_heads (
 workspace_id TEXT PRIMARY KEY REFERENCES ai_runtime_workspaces(workspace_id),
 owner_id TEXT NOT NULL REFERENCES users(id),
 epoch INTEGER NOT NULL CHECK(epoch>0), workspace_generation INTEGER NOT NULL CHECK(workspace_generation>0),
 settings_version INTEGER, settings_sha TEXT, account_sha TEXT,
 CHECK((settings_version IS NULL AND settings_sha IS NULL AND account_sha IS NULL)
   OR (settings_version IS NOT NULL AND settings_version>0 AND settings_sha IS NOT NULL AND length(settings_sha)=64 AND account_sha IS NOT NULL AND length(account_sha)=64))
);
CREATE TABLE ai_verified_transcripts (
 owner_id TEXT NOT NULL, workspace_id TEXT NOT NULL, source_id TEXT NOT NULL,
 epoch INTEGER NOT NULL, head_generation INTEGER NOT NULL, workspace_generation INTEGER NOT NULL,
 source_revision TEXT NOT NULL, drive_version TEXT NOT NULL, folder_id TEXT NOT NULL,
 body_sha TEXT NOT NULL CHECK(length(body_sha)=64), title_sha TEXT NOT NULL CHECK(length(title_sha)=64),
 class_json TEXT NOT NULL CHECK(json_valid(class_json)), policy_stamp TEXT NOT NULL,
 PRIMARY KEY(owner_id,workspace_id,source_id),
 FOREIGN KEY(owner_id,workspace_id,source_id) REFERENCES ai_preview_authority_heads(owner_id,workspace_id,source_id)
);
