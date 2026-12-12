"""GitHub check evidence through the real sync and task reconciliation, offline."""
from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlsplit

import app
from core.db import WorkspaceDB
from core.structured import sync_structured

SOURCE = "github:Org/api#7"
STALE = "CI previously failing (checks unavailable)"


def checks(*conclusions):
    return {"total_count": len(conclusions), "check_runs": [{"conclusion": c} for c in conclusions]}


class GitHubCheckRecovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = WorkspaceDB(Path(tmp.name) / "w.db", Path(tmp.name) / "backups")
        self.config = {"github": {"enabled": True, "username": "sam", "repos": ["Org/api"]}}
        self.pr = {"number": 7, "title": "Add cache", "user": {"login": "sam"}, "state": "open"}
        self.head = "abc"
        self.conflicts = False

    def sync(self, response, *, complete=True):
        def fetch(req, **_):
            path = urlsplit(req.full_url).path
            if path == "/repos/Org/api/pulls":
                data = [self.pr]
            elif path == "/repos/Org/api/pulls/7":
                data = {"mergeable_state": "dirty" if self.conflicts else "clean", "head": {"sha": self.head}}
            elif path == "/repos/Org/api/pulls/7/reviews":
                data = []
            elif path == f"/repos/Org/api/commits/{self.head}/check-runs":
                if isinstance(response, int):
                    raise HTTPError(req.full_url, response, "unavailable", {}, io.BytesIO(b"{}"))
                data = response
            elif path == "/repos/Org/other/pulls":
                raise HTTPError(req.full_url, 401, "unavailable", {}, io.BytesIO(b"{}"))
            else:
                raise AssertionError(path)
            return io.BytesIO(json.dumps(data).encode())

        with patch.dict(os.environ, {"GITHUB_TOKEN": "fake"}, clear=True), \
                patch("connectors.github.load_dotenv", None), patch("urllib.request.urlopen", fetch), \
                patch("connectors.github.QuotaPacer.acquire"), redirect_stdout(io.StringIO()):
            fresh = app.run_all_syncs(self.db, self.config)
            self.assertEqual("github" in fresh, complete)
            sync_structured(self.db, self.config, fresh)
        tasks = self.db.get_tasks("source_id = ?", (SOURCE,))
        self.assertLessEqual(len(tasks), 1)
        return tasks[0] if tasks else None

    def test_unavailable_across_heads_and_other_flags_then_recovery(self):
        original = self.sync(checks("failure"))
        self.assertEqual(original["facts"]["flags"], ["CI failing"])
        self.head = "def"
        self.conflicts = True
        self.assertEqual(self.sync(403)["facts"]["flags"], [STALE, "merge conflicts"])
        self.conflicts = False
        for response in (404, 403, {}, checks(None), {"check_runs": [], "total_count": 2}):
            with self.subTest(response=response):
                task = self.sync(response)
                self.assertEqual((task["id"], task["status"]), (original["id"], "open"))
                self.assertEqual(task["facts"]["flags"], [STALE])
        self.assertEqual(self.sync(checks("success"))["status"], "completed")
        self.assertFalse(self.db.get_raw_item_payload(SOURCE).get("ci_unavailable"))
        self.assertEqual(self.sync(403)["status"], "completed")

    def test_first_unknown_is_not_a_failure_and_genuine_empty_is_authoritative(self):
        self.assertIsNone(self.sync(404))
        self.assertTrue(self.db.get_raw_item_payload(SOURCE)["ci_unavailable"])
        self.assertEqual(self.sync(checks("timed_out"))["status"], "open")
        self.assertEqual(self.sync(403)["status"], "open")
        self.assertEqual(self.sync(checks())["status"], "completed")

    def test_manual_dismissal_survives_availability_changes(self):
        task = self.sync(checks("failure"))
        self.db.close_tasks([task["id"]])
        self.assertEqual(self.sync(403)["status"], "completed")
        self.assertEqual(self.sync(checks("failure"))["status"], "completed")

    def test_unrelated_partial_read_cannot_discard_open_task_evidence(self):
        self.sync(checks("failure"))
        self.config["github"]["repos"].append("Org/other")
        self.assertEqual(self.sync(checks("success"), complete=False)["status"], "open")
        self.config["github"]["repos"].pop()
        self.assertEqual(self.sync(404)["facts"]["flags"], [STALE])
        self.assertEqual(self.sync(403)["status"], "open")
        self.assertEqual(self.sync(checks("success"))["status"], "completed")

    def test_unavailable_checks_do_not_freeze_a_conflict_only_task(self):
        self.conflicts = True
        self.assertEqual(self.sync(403)["facts"]["flags"], ["merge conflicts"])
        self.conflicts = False
        self.assertEqual(self.sync(404)["status"], "completed")

    def test_merged_pr_is_authoritative_despite_inaccessible_checks(self):
        self.sync(checks("failure"))
        self.assertEqual(self.sync(403)["status"], "open")
        self.pr.update(state="closed", merged_at="2026-03-12T12:00:00Z")
        self.assertEqual(self.sync(403)["outcome"], "merged")

    def test_terminal_pr_is_authoritative_despite_inaccessible_checks(self):
        self.sync(checks("failure"))
        self.assertEqual(self.sync(404)["status"], "open")
        self.pr["state"] = "closed"
        self.assertEqual(self.sync(404)["outcome"], "closed")
