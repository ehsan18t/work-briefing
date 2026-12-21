-- All tables empty by default. Capability is an independently reviewed, revocable per-policy bound:
-- for any exact backend wire body within max_wire_bytes and the specified max_output_tokens,
-- total_tokens includes model framing AND hidden/reasoning tokens. No estimate from visible output alone.
CREATE TABLE ai_hosted_route_bounds(
    owner_id TEXT NOT NULL, connection_id TEXT NOT NULL, approval_revision INTEGER NOT NULL,
    valid_until_ms INTEGER NOT NULL, terms_permit INTEGER NOT NULL CHECK(terms_permit IN (0,1)),
    max_wire_bytes INTEGER NOT NULL CHECK(max_wire_bytes BETWEEN 1 AND 40960),
    max_output_tokens INTEGER NOT NULL CHECK(max_output_tokens BETWEEN 1 AND 2048),
    total_tokens INTEGER NOT NULL CHECK(total_tokens BETWEEN 1 AND 1000000),
    context_limit INTEGER NOT NULL CHECK(context_limit BETWEEN 1 AND 1000000),
    PRIMARY KEY(owner_id,connection_id,approval_revision),
    FOREIGN KEY(owner_id,connection_id) REFERENCES ai_connections(user_id,id)
);
-- For the single-transcript intent the next dense ordinal grows monotonically. The preset's saved
-- position can be larger when consent omitted an ineligible route; never derive one from the other.
CREATE TABLE ai_hosted_route_cursor(
    run_id TEXT PRIMARY KEY REFERENCES ai_runtime_grants(run_id), unit_id TEXT NOT NULL,
    next_ordinal INTEGER NOT NULL CHECK(next_ordinal BETWEEN 1 AND 64)
);
-- Pure metadata: never store the request, reply, credentials or upstream errors. Filled only for
-- attempts actually reserved under the real transcript recipe. Keep rows permanently on uncertainty.
CREATE TABLE ai_hosted_transcript_attempts(
    attempt_id TEXT PRIMARY KEY REFERENCES ai_runtime_attempts(attempt_id), grant_ordinal INTEGER NOT NULL,
    source_id TEXT NOT NULL, source_revision TEXT NOT NULL, metadata_revision TEXT NOT NULL, plan_id TEXT NOT NULL,
    settings_version INTEGER NOT NULL, render_digest TEXT NOT NULL, release_digest TEXT NOT NULL, end_byte INTEGER NOT NULL,
    reply_digest TEXT CHECK(reply_digest IS NULL OR length(reply_digest)=64)
);
