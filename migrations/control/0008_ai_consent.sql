-- Owned by the trusted Worker. A scope publisher advances the generation when ANY source, metadata,
-- runtime capability or external pool/terms evidence changes. No publisher or default head on install.
CREATE TABLE ai_preview_authority_heads(
 owner_id TEXT NOT NULL REFERENCES users(id), workspace_id TEXT NOT NULL REFERENCES ai_runtime_workspaces(workspace_id),
 source_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0), valid_until_ms INTEGER NOT NULL CHECK(valid_until_ms>0),
 PRIMARY KEY(owner_id,workspace_id,source_id)
);
-- Private short-lived commitments, not a grant. The digest covers private revision/eligibility facts;
-- the request contains identifiers only. No source text, prompt, response, credentials or claim keys.
CREATE TABLE ai_consent_previews(
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), workspace_id TEXT NOT NULL REFERENCES ai_runtime_workspaces(workspace_id),
 source_id TEXT NOT NULL, override_id TEXT, digest TEXT NOT NULL CHECK(length(digest)=64), expires_ms INTEGER NOT NULL,
 consent_id TEXT UNIQUE, consumed_by_run TEXT UNIQUE,
 CHECK (consumed_by_run IS NULL OR consent_id IS NOT NULL)
);
CREATE INDEX ai_consent_owner_expiry ON ai_consent_previews(owner_id,workspace_id,expires_ms);
