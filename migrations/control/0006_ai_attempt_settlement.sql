-- New holds snapshot settlement-critical facts in the hold transaction. Do not backfill:
-- an older attempt's current route or source rows cannot prove what it used.
CREATE TABLE ai_runtime_attempt_evidence(
    attempt_id TEXT PRIMARY KEY NOT NULL REFERENCES ai_runtime_attempts(attempt_id),
    owner_id TEXT NOT NULL, provider TEXT NOT NULL, billing TEXT NOT NULL CHECK(billing='known_nonbillable'),
    primary_keys_json TEXT NOT NULL CHECK(json_valid(primary_keys_json) AND json_type(primary_keys_json)='array'
        AND json_array_length(primary_keys_json) BETWEEN 1 AND 128),
    -- Canonical outcome classification only, never a provider response, secret, prompt or error message.
    settlement_key TEXT
);
CREATE INDEX ai_runtime_attempts_cursor ON ai_runtime_attempts(workspace_id,run_id,stage,unit_id,position);
CREATE INDEX ai_runtime_attempt_source_holds ON ai_runtime_source_holds(attempt_id);
CREATE UNIQUE INDEX ai_runtime_unit_checkpoint ON ai_runtime_attempts(workspace_id,stage,unit_id) WHERE status='checkpointed';
