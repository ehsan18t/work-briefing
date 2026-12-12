"""Synthetic hosted Jira reads and picker discovery against local SQLite."""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from connectors.jira import sync_jira
from jobs import refresh
from jobs.discover import Listing
from test_hosted import workspace


EMPTY = {"name": "No keys", "jira_site": "https://Empty.test:8443/"}
READY = {"name": "Ready", "jira_site": "https://ready.test", "shorthand": "RDY"}


class JiraMissingKeys(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.db = workspace(root)
        self.addCleanup(self.db.conn.close)
        self.db.execute("INSERT INTO runs(id, trigger, state, created_at, claim_gen) VALUES ('r1','web','running','x',1)")
        self.job = refresh.Job(self.db, "r1", 1, refresh.Log(False, io.StringIO()), root)
        self.tokens = {"https://empty.test:8443": "fake-secret", "https://ready.test": "fake-secret"}

    def run_sites(self, projects, *, complete=True, error=None, **jira):
        settings = {
            "jira": {"enabled": True, "email": "user@example.test", **jira},
            "projects": projects, "github": {"enabled": False},
        }
        self.db.execute("INSERT INTO settings(id, version, data_json, updated_at) VALUES (1,1,?,'x')",
                        [json.dumps(settings)])
        result = {"inserted": 0, "updated": 0, "unchanged": 0, "complete": complete}
        with patch.dict("os.environ", {"JIRA_SITES_JSON": json.dumps(self.tokens)}, clear=True), \
                patch("connectors.jira.load_dotenv"), patch("core.localtime.set_timezone"), \
                patch("connectors.jira._sync_jira_target", return_value=result, side_effect=error) as read, \
                patch("jobs.discover._jira_site_options", return_value=(Listing([("ONE", "")], True), [])), \
                patch("core.structured.sync_structured") as structured:
            self.job.run()
        self.fresh = structured.call_args.args[2]
        self.read_keys = [call.kwargs["proj_keys"] for call in read.call_args_list]
        self.pickers = {row["kind"] for row in self.db.execute("SELECT kind FROM discovered_options")}
        return self.job.sources["jira"]

    def test_empty_project_and_legacy_site_still_discover_projects(self):
        status = self.run_sites([EMPTY], base_url="https://ready.test")
        self.assertEqual(status["state"], "not_configured")
        self.assertIn("project keys", status["detail"])
        self.assertIn("empty.test:8443", status["detail"])
        self.assertIn("ready.test", status["detail"])
        self.assertNotIn("user@example.test", status["detail"])
        self.assertNotIn("fake-secret", status["detail"])
        self.assertEqual(self.read_keys, [])
        self.assertNotIn("jira", self.fresh)
        self.assertTrue({"jira_project:empty.test:8443", "jira_project:ready.test"} <= self.pickers)

    def test_mixed_sites_read_shorthand_and_report_skipped_selection(self):
        status = self.run_sites([EMPTY, READY])
        self.assertEqual(self.read_keys, [["RDY"]])
        self.assertIn("jira", self.fresh)
        self.assertEqual(status["state"], "ok")
        self.assertIn("empty.test:8443", status["detail"])
        self.assertNotIn("ready.test", status["detail"])
        self.assertIn("jira_project:empty.test:8443", self.pickers)

    def test_explicit_keys_at_same_host_are_not_skipped(self):
        status = self.run_sites([EMPTY, {**EMPTY, "name": "Keyed", "jira_project_keys": ["ONE"]}])
        self.assertEqual(self.read_keys, [["ONE"]])
        self.assertEqual(status["state"], "ok")
        self.assertIn("empty.test:8443", status["detail"])

    def test_legacy_cli_diagnostic_names_host_only(self):
        output = io.StringIO()
        with patch("connectors.jira.load_dotenv"), redirect_stdout(output):
            stats = sync_jira(None, {"jira": {"enabled": True, "base_url": "https://Empty.test:8443/path"}})
        self.assertFalse(stats.get("complete"))
        self.assertIn("empty.test:8443", output.getvalue())
        self.assertNotIn("/path", output.getvalue())

    def test_mixed_read_failure_is_not_hidden(self):
        status = self.run_sites([EMPTY, READY], complete=False)
        self.assertEqual(status["state"], "failed")
        self.assertIn("not fully read", status["detail"])
        self.assertNotIn("jira", self.fresh)

    def test_provider_error_before_empty_target_is_not_hidden(self):
        status = self.run_sites([READY, EMPTY], error=RuntimeError("401 reconnect"))
        self.assertEqual(status["state"], "needs_reconnection")
        self.assertIn("401 reconnect", status["detail"])
        self.assertIn("empty.test:8443", status["detail"])
        self.assertNotIn("jira", self.fresh)

    def test_unpinned_site_stays_blocked(self):
        self.tokens = {"https://other.test": "fake-secret"}
        self.assertEqual(self.run_sites([EMPTY])["state"], "blocked")
        self.assertNotIn("jira", self.fresh)
        self.assertEqual(self.pickers, set())
