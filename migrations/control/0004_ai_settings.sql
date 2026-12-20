-- Worker-only metadata and opaque credentials. No migrated routes, default bindings or grants.
CREATE TABLE ai_settings_versions (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    revision INTEGER NOT NULL CHECK(revision > 0)
);
CREATE TABLE ai_connections (
    user_id TEXT NOT NULL REFERENCES users(id),
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    protocol TEXT NOT NULL,
    model TEXT NOT NULL,
    account_id TEXT,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    revision INTEGER NOT NULL CHECK(revision > 0),
    credential_revision INTEGER NOT NULL CHECK(credential_revision > 0),
    authorization_generation INTEGER NOT NULL CHECK(authorization_generation > 0),
    PRIMARY KEY(user_id,id),
    CHECK(deleted = 0 OR enabled = 0)
);
CREATE TABLE ai_credentials (
    user_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    credential_revision INTEGER NOT NULL CHECK(credential_revision > 0),
    key_version INTEGER NOT NULL CHECK(key_version > 0),
    ciphertext TEXT NOT NULL,
    PRIMARY KEY(user_id,connection_id),
    FOREIGN KEY(user_id,connection_id) REFERENCES ai_connections(user_id,id)
);
CREATE TABLE ai_presets (
    user_id TEXT NOT NULL REFERENCES users(id),
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    PRIMARY KEY(user_id,id)
);
CREATE TABLE ai_preset_routes (
    user_id TEXT NOT NULL,
    preset_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK(position >= 0),
    connection_id TEXT NOT NULL,
    PRIMARY KEY(user_id,preset_id,position),
    UNIQUE(user_id,preset_id,connection_id),
    FOREIGN KEY(user_id,preset_id) REFERENCES ai_presets(user_id,id),
    FOREIGN KEY(user_id,connection_id) REFERENCES ai_connections(user_id,id)
);
CREATE TABLE ai_bindings (
    user_id TEXT NOT NULL REFERENCES users(id),
    context TEXT NOT NULL CHECK(context IN ('interactive','morning','mcp')),
    stage TEXT NOT NULL CHECK(stage IN ('transcript_extraction','task_note_extraction','evidence_review')),
    preset_id TEXT,
    revision INTEGER NOT NULL CHECK(revision > 0),
    PRIMARY KEY(user_id,context,stage),
    FOREIGN KEY(user_id,preset_id) REFERENCES ai_presets(user_id,id)
);

-- Bounding editor queries by live rows, not lifetime history, also bounds mutation preflight.
CREATE INDEX idx_ai_connections_live ON ai_connections(user_id,id) WHERE deleted=0;
CREATE INDEX idx_ai_presets_live ON ai_presets(user_id,id) WHERE deleted=0;
