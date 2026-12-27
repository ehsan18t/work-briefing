"""Concurrent existing-task edits through the real hosted checkpoint on file-backed SQLite."""
from __future__ import annotations

import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from jobs import refresh, snapshot
from jobs.snapshot_checkpoint import StaleSnapshot
from test_hosted import add_task, workspace


class TaskMerge(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.remote = workspace(self.root)
        self.addCleanup(self.remote.conn.close)
        run, gen = refresh.claim(self.remote, "", False)
        self.job = refresh.Job(self.remote, run, gen, refresh.Log(False, io.StringIO()), self.root)

    def start(self, **fields):
        add_task(self.remote, "T-001", "Original", **fields)
        snapshot.download(self.remote, self.job.local)
        snapshot.copy(self.job.local, self.job.base)

    def local(self, **fields):
        with closing(sqlite3.connect(self.job.local)) as db, db:
            db.execute("UPDATE tasks SET " + ", ".join(f"{k}=?" for k in fields), list(fields.values()))

    def web(self, **fields):
        self.remote.execute("UPDATE tasks SET revision=revision+1, " + ", ".join(f"{k}=?" for k in fields),
                            list(fields.values()))
        self.remote.execute("INSERT INTO task_history(task_id, at, actor, action) VALUES ('T-001', 'now', 'bot', 'edit')")

    def task(self):
        return self.remote.execute("SELECT * FROM tasks WHERE id='T-001'")[0]

    def saved(self):
        remote = self.task()
        for path in (self.job.local, self.job.base):
            with closing(sqlite3.connect(path)) as db:
                db.row_factory = sqlite3.Row
                self.assertEqual(dict(db.execute("SELECT * FROM tasks WHERE id='T-001'").fetchone()), remote)
        return remote

    def test_locking_unchanged_values_beats_runner_value_and_stale_evidence(self):
        self.start(priority="low", project="Alpha", due_date="2026-12-12", facts_json='{"token":"v1"}')
        self.local(title="Runner", priority="high", project="Runner project", due_date="2026-12-15",
                   due_quote="Runner quote", facts_json='{"ai_due":true,"token":"v2","ai_waiting":true}',
                   requester="Team")
        # edit_task sets all four ownership markers even though none of the displayed values changed.
        self.web(user_title=1, user_priority=1, facts_json='{"token":"v1","my_due":true,"user_project":1}')
        self.job.checkpoint("chunk")
        row = self.saved()
        self.assertEqual((row["title"], row["user_title"], row["priority"], row["user_priority"]),
                         ("Original", 1, "low", 1))
        self.assertEqual((row["due_date"], row["due_quote"], row["project"], row["requester"], row["revision"]),
                         ("2026-12-12", "", "Alpha", "Team", 3))
        self.assertEqual(json.loads(row["facts_json"]), {"my_due": True, "user_project": 1,
                                                         "token": "v2", "ai_waiting": True})
        self.job.checkpoint("chunk")
        self.assertEqual(self.saved(), row)
        self.assertEqual(self.remote.execute("SELECT task_id,actor,action FROM task_history"),
                         [{"task_id": "T-001", "actor": "bot", "action": "edit"}])

    def test_priority_unlock_due_clear_after_first_read_replans_from_latest_row(self):
        self.start(priority="high", user_priority=1)
        self.local(priority="low", due_date="2026-12-18", due_quote="Friday", facts_json='{"ai_due":true}',
                   notes="Runner notes")
        real = self.remote.transaction
        first = True

        def edit_before_write(*args):
            nonlocal first
            if first:
                first = False
                self.web(priority="", user_priority=0, due_date=None, due_quote="", facts_json='{"my_due":true}')
            return real(*args)

        with patch.object(self.remote, "transaction", edit_before_write):
            self.job.checkpoint("review")
        row = self.saved()
        self.assertEqual((row["priority"], row["user_priority"], row["due_date"], row["due_quote"]),
                         ("", 0, None, ""))
        self.assertEqual((json.loads(row["facts_json"]), row["notes"], row["revision"]),
                         ({"my_due": True}, "Runner notes", 3))

    def test_later_website_revision_protects_reaffirmed_already_owned_values(self):
        old = '{"my_due":true,"user_project":1,"token":"v1"}'
        self.start(user_title=1, priority="low", user_priority=1, due_date="2026-12-12",
                   project="Alpha", facts_json=old)
        self.local(title="Private", priority="high", due_date="2026-12-14", due_quote="private evidence",
                   project="Other", facts_json='{"ai_due":true,"token":"v2"}', requester="Runner")
        self.web(title="Original", priority="low", due_date="2026-12-12", project="Alpha", facts_json=old)
        self.job.checkpoint("chunk")
        row = self.saved()
        self.assertEqual((row["title"], row["priority"], row["due_date"], row["due_quote"], row["project"]),
                         ("Original", "low", "2026-12-12", "", "Alpha"))
        self.assertEqual((row["requester"], row["revision"], json.loads(row["facts_json"])),
                         ("Runner", 3, {"my_due": True, "user_project": 1, "token": "v2"}))

    def test_local_only_group_changes_are_not_treated_as_website_changes(self):
        self.start(user_title=1, due_date="2026-12-12", facts_json='{"my_due":true}')
        self.local(title="Private feedback title", due_date="2026-12-15")
        self.job.checkpoint("chunk")
        row = self.saved()
        self.assertEqual((row["title"], row["user_title"], row["due_date"], json.loads(row["facts_json"])),
                         ("Private feedback title", 1, "2026-12-15", {"my_due": True}))

    def test_facts_merge_top_level_keys_only_with_remote_tiebreak_including_deletion(self):
        base = {"drop_local": "old", "drop_remote": "old", "to_null": 4, "both": "old",
                "list": [1], "obj": {"unchanged": 0}, "typed": True, "same": 1}
        local = {"local_only": 7, "drop_remote": 3, "to_null": None, "both": "runner",
                 "list": [1, 2], "obj": {"unchanged": 0, "runner": True}, "typed": False, "same": 2}
        remote = {"web_only": 9, "drop_local": "old", "to_null": 4, "both": "web",
                  "list": [0, 1], "obj": {"unchanged": 0, "web": True}, "typed": 1, "same": 2, "new_null": None}
        self.start(facts_json=json.dumps(base))
        self.local(facts_json=json.dumps(local))
        self.web(facts_json=json.dumps(remote))
        self.job.checkpoint("chunk")
        actual = json.loads(self.saved()["facts_json"])
        self.assertEqual(actual, {"local_only": 7, "web_only": 9, "to_null": None, "both": "web",
                                  "list": [0, 1], "obj": {"unchanged": 0, "web": True},
                                  "typed": 1, "same": 2, "new_null": None})
        self.assertIs(type(actual["typed"]), int)

    def test_equivalent_exponent_and_integer_fact_spellings_do_not_hide_a_local_change(self):
        self.start(facts_json='{"x":1e23}')
        self.local(facts_json='{"x":7}')
        self.web(facts_json='{"x":100000000000000000000000,"web":1}')
        self.job.checkpoint("chunk")
        self.assertEqual(json.loads(self.saved()["facts_json"]), {"x": 7, "web": 1})

    def test_semantically_unchanged_facts_preserve_exact_remote_bytes_and_revision(self):
        base = '{"nested":{"list":[true,1],"z":0},"alpha":0.25}'
        formatted = '{ "alpha": 0.25, "nested": { "z": 0, "list": [true, 1] } }'
        self.start(facts_json=base)
        self.local(facts_json=formatted)
        self.job.checkpoint("chunk")
        row = self.saved()
        self.assertEqual((row["facts_json"], row["revision"], self.job.counts["written"]), (base, 1, 0))

    def test_opaque_legacy_facts_keep_original_bytes_on_independent_edits(self):
        # A list is not a top-level facts map. Never reinterpret it as {}.
        raw = '[ "earlier", { "due": null } ]'
        self.start(facts_json=raw)
        self.local(requester="Runner")
        self.web(user_title=1)
        self.job.checkpoint("chunk")
        row = self.saved()
        self.assertEqual((row["facts_json"], row["requester"], row["user_title"], row["revision"]), (raw, "Runner", 1, 3))

    def test_divergent_edits_to_unreadable_facts_fail_before_writing(self):
        self.start(facts_json="{broken")
        self.local(facts_json='{"mine":true}', requester="Runner")
        remote_raw = '{"duplicate":0,"duplicate":1}'
        self.web(facts_json=remote_raw)
        with self.assertRaisesRegex(StaleSnapshot, "unreadable or non-object facts_json"):
            self.job.checkpoint("chunk")
        self.assertEqual((self.task()["facts_json"], self.task()["requester"], self.task()["revision"]),
                         (remote_raw, None, 2))
        with closing(sqlite3.connect(self.job.local)) as db:
            self.assertEqual(db.execute("SELECT facts_json,requester FROM tasks").fetchone(), ('{"mine":true}', "Runner"))

    def lose_ack(self):
        real = self.remote.transaction

        def crash(*args):
            real(*args)
            raise KeyboardInterrupt("lost acknowledgment")

        with patch.object(self.remote, "transaction", crash), self.assertRaises(KeyboardInterrupt):
            self.job.checkpoint("chunk")
        self.assertEqual(self.task()["revision"], 3)

    def test_receipt_recovery_does_not_attach_web_lock_to_subsequent_private_title(self):
        self.start()
        self.local(requester="Runner")
        self.web(user_title=1)
        self.lose_ack()
        self.local(title="Subsequent private edit")
        with self.assertRaisesRegex(StaleSnapshot, "local task changed during checkpoint recovery"):
            self.job.checkpoint("recovery")
        self.assertEqual((self.task()["title"], self.task()["user_title"], self.task()["revision"]), ("Original", 1, 3))
        with closing(sqlite3.connect(self.job.local)) as db:
            self.assertEqual(db.execute("SELECT title,user_title FROM tasks").fetchone(), ("Subsequent private edit", 0))
        with closing(sqlite3.connect(self.job.base)) as db:
            self.assertIsNotNone(db.execute("SELECT pending FROM _snapshot_fence").fetchone()[0])

    def test_receipt_recovery_carries_forward_disjoint_new_private_fact(self):
        self.start(facts_json='{"token":"v1"}')
        self.local(requester="Runner")
        self.web(facts_json='{"token":"v1","user_project":1}')
        self.lose_ack()
        self.local(facts_json='{"token":"v2"}')
        self.job.checkpoint("recovery")
        row = self.saved()
        self.assertEqual((json.loads(row["facts_json"]), row["revision"]), ({"token": "v2", "user_project": 1}, 4))

    def test_concurrent_web_edits_preserve_runner_evidence_json(self):
        initial_ev = json.dumps([
            {"source": "transcript:doc-1", "type": "meeting", "where": "Standup", "when": "2026-12-11",
             "who": "Ishmamur", "quote": "Ishmamur: Verify WIF on UAT", "link": "https://docs.google.com/document/d/doc-1",
             "ordinal": 1}
        ])
        updated_ev = json.dumps([
            {"source": "transcript:doc-1", "type": "meeting", "where": "Standup", "when": "2026-12-11",
             "who": "Ishmamur", "quote": "Ishmamur: Verify WIF on UAT", "link": "https://docs.google.com/document/d/doc-1",
             "ordinal": 1},
            {"source": "chat:spaces/S/messages/9", "type": "chat", "where": "Team (SPACE)", "when": "2026-12-12T08:00:00Z",
             "who": "Ishmamur", "quote": "Any update on WIF?", "why": "Follow-up in team chat",
             "link": "https://chat.google.com/room/S/t1"},
        ])
        self.start(priority="medium", due_date="2026-12-12", evidence_json=initial_ev)
        self.local(
            evidence_json=updated_ev,
            sources_json='["transcript:doc-1","chat:spaces/S/messages/9"]',
            priority="high",
            due_date="2026-12-14",
        )
        self.web(
            title="Web renamed title",
            user_title=1,
            priority="urgent",
            user_priority=1,
            planned_date="2026-12-13",
            notes="Checked with QA",
            facts_json='{"my_due":true}',
        )
        self.job.checkpoint("chunk")
        row = self.saved()
        self.assertEqual(row["title"], "Web renamed title")
        self.assertEqual(row["priority"], "urgent")
        self.assertEqual(row["planned_date"], "2026-12-13")
        self.assertEqual(row["notes"], "Checked with QA")
        self.assertEqual(json.loads(row["evidence_json"]), json.loads(updated_ev))
        self.assertEqual(json.loads(row["sources_json"]), ["transcript:doc-1", "chat:spaces/S/messages/9"])
        self.assertEqual(row["revision"], 3)
