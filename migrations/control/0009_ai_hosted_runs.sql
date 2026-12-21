-- No defaults, backfill, routes or deployments. Only trusted control provisioning may supply
-- this immutable-release expectation after independent release/dependency/installation checks.
CREATE TABLE ai_hosted_installations(
    workspace_id TEXT PRIMARY KEY REFERENCES ai_runtime_workspaces(workspace_id),
    generation INTEGER NOT NULL CHECK(generation>0),
    repo TEXT NOT NULL, repository_id TEXT NOT NULL, release_id TEXT NOT NULL, tag TEXT NOT NULL,
    commit_sha TEXT NOT NULL, release_digest TEXT NOT NULL, audience TEXT NOT NULL,
    max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 16),
    max_tokens INTEGER NOT NULL CHECK(max_tokens BETWEEN 1 AND 1000000),
    valid_until_ms INTEGER NOT NULL CHECK(valid_until_ms>0)
);
-- Intent commits atomically with single-use confirmation consumption. Retain tombstones
-- even after expiry, cancellation or lost acknowledgments; never use workspace rows for authority.
CREATE TABLE ai_hosted_intents(
    run_id TEXT PRIMARY KEY, consent_id TEXT NOT NULL UNIQUE,
    workspace_id TEXT NOT NULL REFERENCES ai_runtime_workspaces(workspace_id), owner_id TEXT NOT NULL REFERENCES users(id),
    state TEXT NOT NULL CHECK(state IN ('active','cancelled','expired','done')),
    authorization_generation INTEGER NOT NULL, settings_revision INTEGER NOT NULL,
    authority_generation INTEGER NOT NULL, source_id TEXT NOT NULL, source_revision TEXT NOT NULL,
    metadata_revision TEXT NOT NULL, render_digest TEXT NOT NULL CHECK(length(render_digest)=64),
    recipe TEXT NOT NULL CHECK(recipe='transcript.extract.legacy-yaml:v1'),
    consent_digest TEXT NOT NULL CHECK(length(consent_digest)=64), override_id TEXT, preset_id TEXT NOT NULL, preset_revision INTEGER NOT NULL,
    route_ids TEXT NOT NULL CHECK(json_valid(route_ids)), required_classes TEXT NOT NULL CHECK(json_valid(required_classes)),
    routes_snapshot TEXT NOT NULL CHECK(json_valid(routes_snapshot)), install_snapshot TEXT NOT NULL CHECK(json_valid(install_snapshot)),
    selection_json TEXT NOT NULL CHECK(json_valid(selection_json)), expires_ms INTEGER NOT NULL,
    max_attempts INTEGER NOT NULL, max_tokens INTEGER NOT NULL, lease_hash TEXT CHECK(length(lease_hash)=64)
);
CREATE UNIQUE INDEX ai_hosted_active ON ai_hosted_intents(workspace_id) WHERE state='active';
CREATE INDEX ai_hosted_owner_lookup ON ai_hosted_intents(owner_id,workspace_id,consent_id);
