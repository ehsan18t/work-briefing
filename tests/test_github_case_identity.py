"""Offline regression cases for case-only GitHub repo edits and mail handoffs."""
from __future__ import annotations

import os
from unittest.mock import patch

from connectors import github
from test_briefing import Base, iso


class GitHubCaseIdentity(Base):
    def setUp(self):
        super().setUp()
        self.config["github"] = {"enabled": True, "username": "sam", "check_open_pr_reviews": False}
        self.pull = {"number": 7, "title": "Add cache", "user": {"login": "ana"},
                     "requested_reviewers": [{"login": "sam"}]}
        self.requested = iso(days=-1)
        self.checks = {"check_runs": [{"conclusion": "failure"}]}

    def fetch(self, url, *_):
        if "/pulls?" in url:
            repo = url.split("/repos/")[1].split("/pulls")[0]
            return [{**self.pull, "html_url": f"https://github.com/{repo}/pull/7"}]
        if "/timeline?" in url:
            return [{"event": "review_requested", "requested_reviewer": {"login": "sam"},
                     "created_at": self.requested}]
        if url.endswith("/pulls/7"):
            return {"mergeable_state": "clean", "head": {"sha": "abc"}}
        if "/reviews?" in url:
            return []
        if "/check-runs?" in url:
            return self.checks
        raise AssertionError(url)

    def read(self, *repos, reconcile=True):
        self.config["github"]["repos"] = [{"repo": r} for r in repos]
        with patch.dict(os.environ, {"GITHUB_TOKEN": "fixture"}), patch.object(github, "load_dotenv", None), \
                patch.object(github, "_github_get", self.fetch):
            stats = github.sync_github(self.db, self.config)
        self.assertTrue(stats["complete"])
        if reconcile:
            self.sync("github", "gmail")

    def mail(self, n, body):
        self.item("gmail", f"gmail:{n}", {"from": "Ana <notifications@github.com>", "body": body},
                  when=iso(minutes=n))

    def test_case_edit_dismiss_repeat_request_close_preserves_locked_task(self):
        self.read("Org/Api")
        first, = self.db.get_tasks()
        with self.db.connect() as conn:
            conn.execute("UPDATE tasks SET title='Manual', user_title=1, priority='low', user_priority=1")
        self.db.close_tasks([first["id"]])
        self.read("ORG/api")
        dismissed, = self.db.get_tasks()
        self.assertEqual(dismissed["status"], "completed")
        self.assertEqual(dismissed["facts"]["token"], first["facts"]["token"])
        self.requested = iso(days=1)
        self.read("org/API")
        reopened, = self.db.get_tasks()
        self.assertEqual(reopened["status"], "open")
        self.pull["state"] = "closed"
        self.read("Org/API")
        closed, = self.db.get_tasks()
        self.assertEqual((closed["id"], closed["source_id"], closed["status"], closed["outcome"]),
                         (first["id"], "review:Org/Api#7", "completed", "closed"))
        self.assertEqual((closed["title"], closed["priority"]), ("Manual", "low"))
        raw, = self.db.get_raw_items("github")
        self.assertEqual((raw["source_key"], raw["thread_id"], raw["container"], raw["payload"]["repo"]),
                         ("github:Org/Api#7", "Org/Api#7", "Org/Api", "Org/Api"))

    def test_own_dismissal_survives_unknown_ci_and_case_edits(self):
        self.pull.update(user={"login": "sam"}, requested_reviewers=[])
        self.read("Org/Api")
        first, = self.db.get_tasks()
        self.db.close_tasks([first["id"]])
        self.checks = {}
        self.read("org/api")
        raw, = self.db.get_raw_items("github")
        self.assertTrue(raw["payload"]["ci_unavailable"])
        self.assertEqual(raw["payload"]["ci_action_token"], first["facts"]["token"])
        same, = self.db.get_tasks()
        self.assertEqual((same["id"], same["status"]), (first["id"], "completed"))

    def test_unknown_ci_recovers_open_task_under_different_raw_spelling(self):
        self.pull.update(user={"login": "sam"}, requested_reviewers=[])
        self.read("Org/Api")
        first, = self.db.get_tasks()
        # Simulate a partial read that updated the raw row but did not reconcile the task.
        with self.db.connect() as conn:
            conn.execute("UPDATE tasks SET source_id='github:ORG/api#7'")
        self.checks = {"check_runs": []}
        self.read("Org/Api", reconcile=False)
        self.checks = {}
        self.read("org/api")
        same, = self.db.get_tasks()
        self.assertEqual((same["id"], same["source_id"], same["status"]),
                         (first["id"], "github:ORG/api#7", "open"))
        self.assertEqual(same["facts"]["flags"], ["CI previously failing (checks unavailable)"])

    def test_distinct_repos_and_kinds_do_not_collapse(self):
        self.read("Org/Api", "Other/Api", "ORG/web")
        self.pull.update(user={"login": "sam"}, requested_reviewers=[])
        self.read("ORG/API", "org/api")
        self.assertEqual(len(self.db.get_raw_items("github")), 3)
        self.assertEqual({t["source_id"]: t["status"] for t in self.db.get_tasks()}, {
            "review:Org/Api#7": "completed", "github:Org/Api#7": "open",
            "review:Other/Api#7": "open", "review:ORG/web#7": "open",
        })

    def test_mail_handoff_and_mixed_case_close(self):
        self.mail(1, "@ana requested your review on: Org/Api#7 Add cache.")
        self.sync("gmail")
        first, = self.db.get_tasks()
        self.mail(2, "Merged #7 into main. https://github.com/ORG/API/pull/7")
        self.read("org/api")
        synced, = self.db.get_tasks()
        self.assertEqual((synced["id"], synced["status"]), (first["id"], "open"))
        self.assertIn("requested_at", synced["facts"])
        self.config["github"]["repos"] = ["Other/api"]
        self.sync("gmail", "github")
        closed, = self.db.get_tasks()
        self.assertEqual((closed["id"], closed["outcome"]), (first["id"], "merged"))
        self.mail(3, "@ana requested your review on: ORG/api#7 Review changes.")
        self.sync("gmail")
        reopened, = self.db.get_tasks()
        self.assertEqual((reopened["source_id"], reopened["status"]), ("review:Org/Api#7", "open"))
        self.pull["state"] = "closed"
        self.read("ORG/API")
        final, = self.db.get_tasks()
        self.assertEqual((final["id"], final["outcome"]), (first["id"], "closed"))

    def test_ambiguous_raw_aliases_are_held(self):
        self.read("Org/Api")
        raw, = self.db.get_raw_items("github")
        self.item("github", "github:org/API#7", {**raw["payload"], "repo": "org/API", "live_state": "CLOSED"})
        before = self.db.get_raw_items("github"), self.db.get_tasks()
        self.pull["state"] = "closed"
        self.read("ORG/api")
        self.assertEqual((self.db.get_raw_items("github"), self.db.get_tasks()), before)

    def test_ambiguous_task_aliases_are_held_even_on_mail(self):
        self.mail(1, "@ana requested your review on: Org/Api#7 Add cache.")
        self.sync("gmail")
        with self.db.connect() as conn:
            conn.execute("UPDATE tasks SET title='Manual', user_title=1")
            conn.execute("INSERT INTO tasks (id, source_id, title, kind, status, first_seen, last_activity, "
                         "created_at, updated_at) SELECT 'T-002', 'review:org/API#7', 'Other', kind, 'completed', "
                         "first_seen, last_activity, created_at, updated_at FROM tasks")
        before = self.db.get_tasks()
        self.mail(2, "Closed #7. https://github.com/ORG/API/pull/7")
        self.sync("gmail")
        self.read("ORG/api")
        self.assertEqual(self.db.get_tasks(), before)
