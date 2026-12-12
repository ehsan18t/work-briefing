"""Jira picker cleanup through the hosted job, with local SQLite and fake listings."""
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from jobs import refresh
from jobs.discover import Listing
from jobs.hrana import GuardFailed
from jobs.settings import build_config, validate
from test_hosted import workspace


class JiraDiscoveryRemoval(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.db = workspace(root)
        self.addCleanup(self.db.conn.close)
        self.db.execute("INSERT INTO runs(id, trigger, state, created_at, claim_gen) VALUES ('r1','web','running','x',1)")
        self.job = refresh.Job(self.db, "r1", 1, refresh.Log(False, io.StringIO()), root)
        self.config = build_config(validate({
            "github": {"enabled": False},
            "jira": {"enabled": True, "email": "user@example.test", "base_url": "https://legacy.test"},
            "projects": [
                {"name": "Alpha", "shorthand": "ALP", "jira_site": "https://Alpha.test:8443/"},
                {"name": "Beta", "shorthand": "BET", "jira_site": "https://alpha.test:8443"},
            ],
        }), str(root))
        self.groups = ("jira_project", "jira_status")
        self.old = {"jiraXproject:other", "jira_status_extra:other", "other:alpha.test"}
        for group in self.groups:
            self.old.update({group, f"{group}:alpha.test", f"{group}:alpha.test:8443", f"{group}:legacy.test"})
        for kind in self.old:
            self.db.execute("INSERT INTO discovered_options VALUES (?, 'OLD', '', 'x', 'r0')", [kind])

    def old_kinds(self):
        return {r["kind"] for r in self.db.execute("SELECT kind FROM discovered_options WHERE run_id='r0'")}

    def save(self, tokens, result):
        with patch.dict("os.environ", {"JIRA_SITES_JSON": json.dumps(tokens)}, clear=True), \
                patch("jobs.discover._jira_site_options", side_effect=result) as fetch:
            self.job.mark_unconfigured(self.config)
            self.job.save_discovered(self.config)
        return fetch

    def test_failed_listing_and_missing_pin_are_not_removals(self):
        fetch = self.save({"https://legacy.test": "fake"}, OSError("listing failed"))
        fetch.assert_called_once_with("https://legacy.test", "user@example.test", "fake")
        self.assertEqual(self.old_kinds(), self.old - {"jira_project:alpha.test", "jira_status:alpha.test"})

    def test_capped_projects_and_complete_statuses_use_their_own_rules(self):
        self.save({"https://alpha.test:8443": "fake"}, lambda *_: (Listing([("NEW", "")], False), ["Done"]))
        self.assertEqual(self.old_kinds(), self.old - {
            "jira_project:alpha.test", "jira_status:alpha.test", "jira_status:alpha.test:8443",
        })
        self.assertEqual(self.db.execute("SELECT value FROM discovered_options WHERE kind='jira_project:alpha.test:8443' "
                                         "AND run_id='r1'"), [{"value": "NEW"}])

    def test_no_authorized_site_still_clears_jira_only(self):
        fetch = self.save({"https://other.test": "fake"}, OSError())
        fetch.assert_not_called()
        self.assertEqual(self.old_kinds(), {"jiraXproject:other", "jira_status_extra:other", "other:alpha.test"})

    def test_stale_claim_keeps_all_groups(self):
        self.db.execute("UPDATE runs SET claim_gen=2 WHERE id='r1'")
        with self.assertRaises(GuardFailed):
            self.save({"https://legacy.test": "fake"}, OSError())
        self.assertEqual(self.old_kinds(), self.old)
