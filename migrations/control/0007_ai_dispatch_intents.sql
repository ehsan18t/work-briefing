-- Consumed before any protected workflow POST. A lost reply or restart never unlocks another launch.
-- No tokens, source data or provider credentials. The actual GitHub ID belongs in ai_runtime_dispatches.
CREATE TABLE ai_runtime_dispatch_intents(
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES ai_runtime_grants(run_id),
    dispatch_generation INTEGER NOT NULL CHECK(dispatch_generation>0),
    nonce TEXT NOT NULL UNIQUE,
    repository_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    tag TEXT NOT NULL,
    release_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    release_digest TEXT NOT NULL
);
