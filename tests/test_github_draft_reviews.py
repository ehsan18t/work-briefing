"""Offline draft review refresh through GitHub sync and structured reconciliation."""
import os
from unittest.mock import patch

from connectors import github
from test_briefing import Base, iso


def review(state, login="Sam"):
    return {"state": state, "user": {"login": login}}


class DraftReviews(Base):
    def setUp(self):
        super().setUp()
        self.config["github"] = {"enabled": True, "username": "sam", "repos": ["Org/Api"]}
        self.pull = {"number": 7, "title": "Add cache", "user": {"login": "ana"}, "draft": True}
        self.requested_at = iso(days=-1)

    def refresh(self, *pages, complete=True):
        repo, = self.config["github"]["repos"]
        pull = {**self.pull, "html_url": f"https://github.com/{repo}/pull/7"}
        replies = [[pull], *pages]
        if pull.get("requested_reviewers"):
            replies.append([{"event": "review_requested", "requested_reviewer": {"login": "sam"},
                             "created_at": self.requested_at}])
        with patch.dict(os.environ, {"GITHUB_TOKEN": "fixture"}), patch.object(github, "load_dotenv", None), \
                patch.object(github, "_github_get", side_effect=replies) as get:
            stats = github.sync_github(self.db, self.config)
        self.assertEqual(stats["complete"], complete)
        self.assertEqual(get.call_count, len(replies))
        for i in range(1, len(pages) + 1):
            self.assertEqual(get.call_args_list[i].args[0],
                             f"https://api.github.com/repos/{repo}/pulls/7/reviews?per_page=100&page={i}")
        if complete:
            self.sync("github")
        raw, = self.db.get_raw_items("github")
        self.assertEqual(raw["source_key"], "github:Org/Api#7")
        return raw["payload"]

    def test_unrequested_review_and_dismissal_refresh_the_same_draft(self):
        first = self.refresh([review("APPROVED"), review("CHANGES_REQUESTED", "ana")])
        self.assertEqual((first["live_state"], first["my_review"]), ("DRAFT", "APPROVED"))
        self.config["github"]["repos"] = ["org/API"]
        self.assertEqual(self.refresh([review("DISMISSED")])["my_review"], "none")
        self.assertEqual(self.db.get_tasks(), [])

    def test_request_wins_until_reviewed_and_dismissal_clears_prior_decision(self):
        self.pull["requested_reviewers"] = [{"login": "SAM"}]
        self.assertEqual(self.refresh([review("CHANGES_REQUESTED")])["my_review"], "requested")
        task, = self.db.get_tasks()
        self.assertEqual((task["priority"], task["facts"]["prior_review"]), ("high", "CHANGES_REQUESTED"))
        self.assertNotIn("re_review", self.refresh([review("DISMISSED")]))
        current, = self.db.get_tasks()
        self.assertEqual((current["id"], current["priority"], current["status"]), (task["id"], "medium", "open"))
        self.pull["requested_reviewers"] = []
        self.assertEqual(self.refresh([review("COMMENTED")])["my_review"], "COMMENTED")
        closed, = self.db.get_tasks()
        self.assertEqual((closed["id"], closed["outcome"]), (task["id"], "I reviewed it"))

    def test_incomplete_second_page_preserves_cached_review(self):
        self.refresh([review("APPROVED")])
        partial = self.refresh([review("COMMENTED")] * 100, RuntimeError("unavailable"), complete=False)
        self.assertEqual(partial["my_review"], "APPROVED")

    def test_disabled_lookup_does_not_read_reviews(self):
        self.config["github"]["check_open_pr_reviews"] = False
        self.assertEqual(self.refresh()["my_review"], "none")

    def test_case_edit_and_new_review_do_not_reopen_a_manually_closed_request(self):
        self.pull["requested_reviewers"] = [{"login": "sam"}]
        self.refresh([])
        task, = self.db.get_tasks()
        self.db.close_tasks([task["id"]])
        self.config["github"]["repos"] = ["ORG/api"]
        self.assertEqual(self.refresh([review("COMMENTED")])["prior_review"], "COMMENTED")
        same, = self.db.get_tasks()
        self.assertEqual((same["id"], same["status"]), (task["id"], "completed"))
