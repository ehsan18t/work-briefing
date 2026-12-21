"""Synthetic mixed-version dispatch, claim fencing and no-AI source checkpoints."""
import io
import json
import tempfile
import unittest
import uuid
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import yaml

from jobs import refresh
from jobs.hrana import DatabaseError, GuardFailed
from test_hosted import workspace


class RefreshModes(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = workspace(self.root)
        self.addCleanup(self.db.conn.close)
        self.run_id = str(uuid.uuid4())
        self.sql = self.db.execute

    def queue(self, mode="sources_only"):
        self.sql("INSERT INTO runs(id,trigger,state,created_at,ai_mode) VALUES (?,'web','queued','now',?)",
                 (self.run_id, mode))

    def test_v5_cached_version_direct_and_stale_claims_fail_at_database(self):
        self.assertLessEqual(refresh.check_version(self.db), 5)
        self.queue()
        # The legacy client's winning update, independent of a version check it may already have cached.
        old = ("UPDATE runs SET state='running',claim_gen=claim_gen+1,job_version=5 WHERE id=? AND claim_gen=? "
               "AND (state IN ('queued','dispatched') OR (state='running' AND heartbeat_at < '2001'))")
        with self.assertRaisesRegex(DatabaseError, "Unsupported refresh mode"):
            self.sql(old, (self.run_id, 0))
        with self.assertRaisesRegex(DatabaseError, "immutable"):
            self.sql("UPDATE runs SET ai_mode='legacy' WHERE id=?", (self.run_id,))
        self.assertIsNone(refresh.claim(self.db, self.run_id, False))  # Older YAML + updated job, no version marker.
        for scheduled in (False, True):
            self.assertIsNone(refresh.claim(self.db, "", False, only_queued=scheduled))
        self.assertEqual(refresh.claim(self.db, self.run_id, False, sources_only=True), (self.run_id, 1))
        self.sql("UPDATE runs SET heartbeat_at='2000' WHERE id=?", (self.run_id,))
        with self.assertRaisesRegex(DatabaseError, "Unsupported refresh mode"):
            self.sql(old, (self.run_id, 1))
        # An older script that does not write a version cannot inherit the previous v6 claim.
        with self.assertRaisesRegex(DatabaseError, "Unsupported refresh mode"):
            self.sql("UPDATE runs SET state='running', claim_gen=claim_gen+1 WHERE id=?", (self.run_id,))
        for scheduled in (False, True):
            self.assertIsNone(refresh.claim(self.db, "", False, only_queued=scheduled))
        self.assertEqual(refresh.claim(self.db, self.run_id, False, sources_only=True), (self.run_id, 2))
        with self.assertRaises(GuardFailed):
            refresh.Job(self.db, self.run_id, 1, refresh.Log(False), self.root).run()
        self.run_id = str(uuid.uuid4())
        self.queue("legacy")
        self.sql(old, (self.run_id, 0))
        self.assertEqual(self.sql("SELECT state FROM runs WHERE id=?", (self.run_id,))[0]["state"], "running")

    def test_manual_or_schedule_never_inherit_managed_ai_modes(self):
        for mode in ("full", "transcripts_only"):
            self.queue(mode)
            for scheduled in (True, False):
                self.assertIsNone(refresh.claim(self.db, "", False, only_queued=scheduled))
            self.assertIsNone(refresh.claim(self.db, self.run_id, False))
            self.assertIsNone(refresh.claim(self.db, self.run_id, False, sources_only=True))
            self.assertEqual(self.sql("SELECT state FROM runs")[0]["state"], "queued")
            self.sql("DELETE FROM runs")
        self.queue("legacy")
        self.assertIsNone(refresh.claim(self.db, "", False, sources_only=True))
        self.assertIsNone(refresh.claim(self.db, self.run_id, False, sources_only=True))
        self.assertEqual(refresh.claim(self.db, self.run_id, False), (self.run_id, 1))

    def test_versioned_job_saves_sources_and_leaves_ai_backlog_even_with_a_key(self):
        self.queue()
        self.sql("INSERT INTO settings(id,version,data_json,updated_at) VALUES(1,1,?,'x')",
                 (json.dumps({name: {"enabled": False} for name in ("gmail", "calendar", "drive_transcripts", "chat", "jira", "github")}),))
        self.sql("INSERT INTO sync_state(key,value) VALUES(?, '1')", (refresh.REVIEW_PENDING,))
        def collect(wdb, config, **options):
            wdb.upsert_transcript("fixture", "fixture", "t", "synthetic text")
            wdb.set_sync_value("fixture_source_checkpoint", "saved")
            return set()
        env = {"TURSO_DATABASE_URL":"https://fixture.invalid", "TURSO_AUTH_TOKEN":"fixture", "BRIEFING_RUN_ID":self.run_id,
               "BRIEFING_SOURCES_ONLY_V1":"true", "GEMINI_API_KEY":"fixture-not-a-key", "BRIEFING_SKIP_BRIEFING":"true"}
        with ExitStack() as stack:
            stack.enter_context(patch.dict("os.environ", env, clear=True))
            stack.enter_context(patch.object(refresh, "Hrana", return_value=self.db))
            sync = stack.enter_context(patch("app.run_all_syncs", side_effect=collect))
            stack.enter_context(patch("jobs.discover.discover", return_value={}))
            stack.enter_context(redirect_stdout(io.StringIO()))
            prohibited = [stack.enter_context(patch(name, side_effect=AssertionError("AI must not run"))) for name in (
                "jobs.refresh.Job.extract", "app.make_counter", "core.llm.LLMClient", "app.extract_pending_transcripts",
                "app.chunk_budget", "app.process_chunk", "app.review_open",
            )]
            self.assertEqual(refresh.main(), 0)
            sync.assert_called_once()
            for call in prohibited:
                call.assert_not_called()
        row = self.sql("SELECT * FROM runs WHERE id=?", (self.run_id,))[0]
        self.assertEqual((row["state"], row["ai_mode"]), ("succeeded", "sources_only"))
        self.assertEqual(json.loads(row["sources_json"])["ai"]["state"], "off")
        self.assertEqual(self.sql("SELECT status,extracted_yaml FROM transcripts"),
                         [{"status":"pending_extraction","extracted_yaml":None}])
        self.assertEqual(self.sql("SELECT value FROM sync_state WHERE key=?", (refresh.REVIEW_PENDING,)), [{"value":"1"}])
        self.assertEqual(self.sql("SELECT value FROM sync_state WHERE key='fixture_source_checkpoint'"), [{"value":"saved"}])

    def test_workflow_maps_versioned_input_and_suppresses_legacy_credential(self):
        path = Path(__file__).resolve().parents[1] / ".github/workflows/refresh.yml"
        workflow = yaml.load(path.read_text(), Loader=yaml.BaseLoader)
        inputs = workflow["on"]["workflow_dispatch"]["inputs"]
        self.assertEqual(inputs["sources_only_v1"]["default"], "false")
        step = next(s for s in workflow["jobs"]["refresh"]["steps"] if s.get("run") == "python -m jobs.refresh")
        self.assertEqual(step["env"]["BRIEFING_SOURCES_ONLY_V1"], "${{ inputs.sources_only_v1 && 'true' || 'false' }}")
        self.assertIn("! inputs.sources_only_v1 && secrets.GEMINI_API_KEY", step["env"]["GEMINI_API_KEY"])
