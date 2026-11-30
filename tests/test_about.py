from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from connectors import jira
from core import about, page, review
from test_briefing import Base


class Descriptions(Base):
    def setUp(self):
        super().setUp()
        self.issue("ALP-1", summary="Send the waitlist email")
        about.save(self.db, "ALP-1", "Email the owner on each signup.", "Waitlist")

    def data(self, text):
        self.chat(1, text)
        return self.batch()[1].split("DATA", 1)[1]

    def test_ticket_explains_a_pr_named_by_number_only(self):
        self.pr(782, title="feat(ALP-1): changes")
        data = self.data("can you review #782?")
        self.assertIn("Email the owner on each signup.", data)
        self.assertIn('"matched_by":"number only"', data)
        self.assertIn('"parent":"Waitlist"', data)

    def test_number_shared_by_two_repositories_matches_neither(self):
        self.pr(782)
        self.pr(782, repo="Org/web")
        self.item("github", "github:Org/web#782", {**self.db.get_raw_item_payload("github:Org/api#782"), "repo": "Org/web"})
        self.assertEqual(about.About(self.db).mentioned("see #782"), {})

    def test_pr_text_only_without_a_described_ticket_and_without_template(self):
        for n in range(1, 8):
            self.pr(n, title="feat(ALP-0000): x" if n == 7 else "feat(ALP-1): x")
            own = "\nCaches the city list." if n == 7 else ""
            about.save(self.db, f"org/api#{n}", "## Summary\n- [ ] Tests\n<!-- hint -->\nDescribe it" + own)
        known = about.About(self.db)
        self.assertEqual(known.entry("org/api#7", 500)["about"], "Caches the city list.")
        self.assertNotIn("about", known.entry("org/api#1", 500))

    def test_budget_keeps_titles_before_descriptions(self):
        about.save(self.db, "ALP-1", "word " * 600)
        known = about.About(self.db)
        (small,) = known.block(["ALP-1"], 60)
        self.assertEqual(small["title"], "Send the waitlist email")
        self.assertNotIn("about", small)
        self.assertEqual(known.block(["ALP-1"], 5), [])

    def test_description_change_does_not_reopen_a_dropped_task(self):
        self.sync()
        self.db.close_tasks([self.by_source("jira:ALP-1")["id"]])
        about.save(self.db, "ALP-1", "Rewritten.")
        self.sync()
        self.assertEqual(self.by_source("jira:ALP-1")["status"], "completed")

    def test_review_sees_what_the_ask_is_about(self):
        self.add_task(title="Check the card", refs=["ALP-1"])
        (prompt, _), = review.build(self.db, self.config, len, 10**9)
        self.assertIn("Email the owner on each signup.", prompt)

    def test_jira_document_to_text(self):
        def node(kind, *content, **attrs):
            return {"type": kind, "content": list(content), "attrs": attrs}

        def para(text):
            return node("paragraph", {"type": "text", "text": text})

        doc = node("doc", para("Goal"), node("bulletList", node("listItem", para("One")),
                   node("listItem", para("Two"))), node("paragraph", node("mention", text="@Ana")))
        self.assertEqual(about.tidy(about.adf_text(doc)), "Goal\n- One\n- Two\n@Ana")
        self.assertEqual(about.adf_text(None), "")


class Titles(Base):
    def test_clear_title(self):
        for title, want in (
            ("feat(ALP-1): add city picker", "Add city picker"),
            ("[ALP-1] Add city picker", "Add city picker"),
            ("ALP-1: add city picker", "Add city picker"),
            ("fix(ALP-1): review comments", "Ticket title"),
            ("ALP-1", "Ticket title"),
        ):
            self.assertEqual(about.clear_title(title, "Ticket title"), want)

    def test_review_line_names_its_ticket(self):
        self.issue("ALP-1", summary="Send the waitlist email", mine=False)
        self.pr(7, title="fix(ALP-1): add report recipients", my_review="requested")
        self.pr(8, title="fix(ALP-1): fixes", my_review="requested")
        self.sync()
        text, lines = page.build(self.db, self.config)
        self.assertIn("**Add report recipients**", text)
        self.assertIn("[ALP-1](https://j/ALP-1) Send the waitlist email · [api #7]", text)
        self.assertIn("**Send the waitlist email**", text)
        self.assertIn("[ALP-1](https://j/ALP-1) · [api #8]", text)
        self.assertEqual(page.read_feedback(text, lines, "2026-01-01"), ([], []))


class OlderTickets(Base):
    def run_sync(self, fail=False):
        self.pr(7, title="feat(ALP-9): x, ALP-0000 and XYZ-4")
        calls = []

        def answer(url, email, token, body, pacer):
            calls.append((url.rsplit("/", 1)[1], body))
            if url.endswith("myself"):
                return {"accountId": "a"}
            if url.endswith("bulkfetch"):
                if fail:
                    raise RuntimeError("no")
                return {"issues": [{"key": "ALP-9", "fields": {"summary": "Old", "status": {
                    "name": "Done", "statusCategory": {"name": "Done"}}}}]}
            return {"issues": [], "isLast": True}

        self.config["jira"] = {"enabled": True, "base_url": "https://j", "project_keys": ["ALP"]}
        with mock.patch.object(jira, "_jira_request", side_effect=answer), \
                mock.patch.dict("os.environ", {"JIRA_API_TOKEN": "x"}), mock.patch("builtins.print"):
            return jira.sync_jira(self.db, self.config), calls

    def test_tickets_outside_the_window_are_read_once(self):
        stats, calls = self.run_sync()
        self.assertEqual(calls[-1][1]["issueIdsOrKeys"], ["ALP-9"])
        self.assertEqual((stats["inserted"], about.About(self.db).ticket("org/api#7")), (1, "ALP-9"))
        self.assertNotIn("bulkfetch", [c[0] for c in self.run_sync()[1]])

    def test_failed_extra_read_leaves_jira_complete(self):
        self.assertTrue(self.run_sync(fail=True)[0]["complete"])


if __name__ == "__main__":
    unittest.main()
