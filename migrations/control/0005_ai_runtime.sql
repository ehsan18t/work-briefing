-- Inert Worker storage only. Existing users gain no grants, routes, or spending authority.
CREATE TABLE ai_schedule_intents(
    workspace_id TEXT NOT NULL REFERENCES users(id), slot_key TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE, time_zone TEXT NOT NULL,
    queued_at_ms INTEGER, covered_hour TEXT, selected INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(workspace_id,slot_key),
    CHECK ((queued_at_ms IS NULL) = (covered_hour IS NULL)),
    CHECK (selected IN (0,1) AND (queued_at_ms IS NULL OR selected=0))
);
CREATE UNIQUE INDEX ai_schedule_selected ON ai_schedule_intents(workspace_id) WHERE selected=1;
CREATE INDEX ai_schedule_pending ON ai_schedule_intents(workspace_id,slot_key) WHERE queued_at_ms IS NULL;
CREATE INDEX ai_schedule_hour_coverage ON ai_schedule_intents(workspace_id,covered_hour) WHERE covered_hour IS NOT NULL;

-- Generations are Worker-owned monotonic fences, never reset/reused on reactivation.
CREATE TABLE ai_runtime_workspaces(
    workspace_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
    authorization_generation INTEGER NOT NULL CHECK(authorization_generation>0)
);
CREATE TABLE ai_runtime_grants(
    run_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES ai_runtime_workspaces(workspace_id),
    owner_id TEXT NOT NULL REFERENCES users(id),
    authorization_generation INTEGER NOT NULL CHECK(authorization_generation>0),
    dispatch_generation INTEGER NOT NULL CHECK(dispatch_generation>0),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
    -- Immutable D selection metadata only. No evidence, credentials, prompts, or provider responses.
    selection_json TEXT NOT NULL CHECK(json_valid(selection_json)), expires_ms INTEGER NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('sources_only','transcripts_only','full')),
    settings_revision INTEGER NOT NULL CHECK(settings_revision>0),
    max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 0 AND 9007199254740991),
    max_tokens INTEGER NOT NULL CHECK(max_tokens BETWEEN 0 AND 9007199254740991),
    used_attempts INTEGER NOT NULL DEFAULT 0 CHECK(used_attempts BETWEEN 0 AND max_attempts),
    reserved_tokens INTEGER NOT NULL DEFAULT 0 CHECK(reserved_tokens BETWEEN 0 AND max_tokens),
    -- D's bound identity/lease, independent of the live control dispatch and claim below.
    bound_repository_id TEXT, bound_github_run_id TEXT, bound_github_attempt INTEGER CHECK(bound_github_attempt>0),
    lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation>=0),
    lease_expires_ms INTEGER NOT NULL DEFAULT 0 CHECK(lease_expires_ms>=0),
    CHECK((bound_repository_id IS NULL)=(bound_github_run_id IS NULL) AND (bound_github_attempt IS NULL)=(bound_github_run_id IS NULL)),
    CHECK((lease_generation=0)=(lease_expires_ms=0) AND (lease_generation=0 OR bound_github_run_id IS NOT NULL)),
    UNIQUE(workspace_id,run_id)
);
-- Inserted only after trusted dispatch confirmation. A job cannot bind its own run or create a claim.
CREATE TABLE ai_runtime_dispatches(
    run_id TEXT PRIMARY KEY REFERENCES ai_runtime_grants(run_id), repository_id TEXT NOT NULL,
    github_run_id TEXT NOT NULL, github_attempt INTEGER NOT NULL CHECK(github_attempt>0),
    dispatch_generation INTEGER NOT NULL CHECK(dispatch_generation>0),
    claim_generation INTEGER NOT NULL DEFAULT 0 CHECK(claim_generation>=0), claim_expires_ms INTEGER NOT NULL DEFAULT 0,
    -- A numbered GitHub rerun is still the same workflow dispatch, not a new binding.
    UNIQUE(repository_id,github_run_id)
);
-- Explicit, revocable Worker policy for this exact revision of a named connection.
-- Editing connection/provider/model/account or rotating the key is never approval. No default policy.
CREATE TABLE ai_runtime_approvals(
    owner_id TEXT NOT NULL, connection_id TEXT NOT NULL, pool_policy_id TEXT NOT NULL,
    data_policy_id TEXT NOT NULL, budget_policy_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0), active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1)),
    connection_revision INTEGER NOT NULL CHECK(connection_revision>0),
    credential_revision INTEGER NOT NULL CHECK(credential_revision>0),
    connection_generation INTEGER NOT NULL CHECK(connection_generation>0),
    billing TEXT NOT NULL CHECK(billing IN ('unknown','known_nonbillable','paid')),
    allowed_classes_json TEXT NOT NULL CHECK(json_valid(allowed_classes_json)),
    PRIMARY KEY(owner_id,connection_id),
    FOREIGN KEY(owner_id,connection_id) REFERENCES ai_connections(user_id,id)
);
-- Prepared Worker inputs and current ordered route decision, not fields accepted from a request.
-- Only one currently selected route for a unit in a grant. Later F settlement governs cursor advances.
CREATE TABLE ai_runtime_units(
    workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, stage TEXT NOT NULL
      CHECK(stage IN ('transcript_extraction','task_note_extraction','evidence_review')), unit_id TEXT NOT NULL,
    context TEXT NOT NULL CHECK(context IN ('interactive','morning','mcp')), manifest_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0), current INTEGER NOT NULL DEFAULT 0 CHECK(current IN (0,1)),
    preset_id TEXT NOT NULL, preset_revision INTEGER NOT NULL, position INTEGER NOT NULL CHECK(position>=0),
    connection_id TEXT NOT NULL, connection_revision INTEGER NOT NULL, credential_revision INTEGER NOT NULL,
    connection_generation INTEGER NOT NULL, approval_revision INTEGER NOT NULL,
    token_bound INTEGER NOT NULL CHECK(token_bound BETWEEN 1 AND 9007199254740991),
    context_limit INTEGER NOT NULL CHECK(context_limit BETWEEN 1 AND 9007199254740991),
    eligible_after_ms INTEGER NOT NULL CHECK(eligible_after_ms>=0),
    PRIMARY KEY(workspace_id,run_id,stage,unit_id),
    FOREIGN KEY(workspace_id,run_id) REFERENCES ai_runtime_grants(workspace_id,run_id)
);
CREATE TABLE ai_runtime_source_heads(
    workspace_id TEXT NOT NULL REFERENCES ai_runtime_workspaces(workspace_id),
    kind TEXT NOT NULL, source_id TEXT NOT NULL, revision TEXT NOT NULL,
    PRIMARY KEY(workspace_id,kind,source_id)
);
CREATE TABLE ai_runtime_unit_sources(
    workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, stage TEXT NOT NULL, unit_id TEXT NOT NULL,
    kind TEXT NOT NULL, source_id TEXT NOT NULL, revision TEXT NOT NULL,
    is_primary INTEGER NOT NULL CHECK(is_primary IN (0,1)), classes_json TEXT NOT NULL CHECK(json_valid(classes_json)),
    PRIMARY KEY(workspace_id,run_id,stage,unit_id,kind,source_id),
    FOREIGN KEY(workspace_id,run_id,stage,unit_id) REFERENCES ai_runtime_units(workspace_id,run_id,stage,unit_id)
);
-- No TTLs/cascading cleanup. A lost response or process crash must not release an obligation.
CREATE TABLE ai_runtime_attempts(
    attempt_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, stage TEXT NOT NULL, unit_id TEXT NOT NULL,
    manifest_id TEXT NOT NULL, position INTEGER NOT NULL, connection_id TEXT NOT NULL, credential_revision INTEGER NOT NULL,
    token_bound INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('reserved','uncertain','accepted','checkpointed','not_sent','safe_failure','unavailable','quota','invalid_key','blocked')),
    -- NULL means no definitive billing classification. Never infer 'not_charged' from an error status.
    failure_billing TEXT CHECK(failure_billing IN ('not_charged','possibly_charged','charged')),
    preset_id TEXT NOT NULL, preset_revision INTEGER NOT NULL, connection_revision INTEGER NOT NULL,
    approval_revision INTEGER NOT NULL, dispatch_generation INTEGER NOT NULL, claim_generation INTEGER NOT NULL,
    UNIQUE(workspace_id,stage,unit_id,attempt_id), UNIQUE(workspace_id,attempt_id),
    FOREIGN KEY(workspace_id,run_id,stage,unit_id) REFERENCES ai_runtime_units(workspace_id,run_id,stage,unit_id)
);
CREATE TABLE ai_runtime_work_holds(
    workspace_id TEXT NOT NULL, stage TEXT NOT NULL, unit_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id,stage,unit_id),
    FOREIGN KEY(workspace_id,stage,unit_id,attempt_id) REFERENCES ai_runtime_attempts(workspace_id,stage,unit_id,attempt_id)
);
CREATE TABLE ai_runtime_source_holds(
    workspace_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL, revision TEXT NOT NULL, attempt_id TEXT NOT NULL,
    PRIMARY KEY(workspace_id,kind,source_id,revision),
    FOREIGN KEY(workspace_id,attempt_id) REFERENCES ai_runtime_attempts(workspace_id,attempt_id)
);
-- A named connection's cooldown or quota does not reset when its key is rotated.
-- Do not infer that separately named connections share a limit, including when a key was reused.
CREATE TABLE ai_runtime_route_blocks(
    owner_id TEXT NOT NULL, connection_id TEXT NOT NULL,
    cooldown_until_ms INTEGER NOT NULL CHECK(cooldown_until_ms>=0),
    quota_until_ms INTEGER NOT NULL CHECK(quota_until_ms>=0),
    PRIMARY KEY(owner_id,connection_id),
    FOREIGN KEY(owner_id,connection_id) REFERENCES ai_connections(user_id,id)
);
-- A confirmed bad key fences exactly that credential revision, including across grants.
CREATE TABLE ai_runtime_invalid_credentials(
    owner_id TEXT NOT NULL, connection_id TEXT NOT NULL, credential_revision INTEGER NOT NULL CHECK(credential_revision>0),
    PRIMARY KEY(owner_id,connection_id,credential_revision),
    FOREIGN KEY(owner_id,connection_id) REFERENCES ai_connections(user_id,id)
);
