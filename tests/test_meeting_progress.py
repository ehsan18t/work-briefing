"""Versioned statement coverage through the real offline CLI and briefing engine."""
from __future__ import annotations

import io
import json
import sys
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
import app
from core import extract, groups, models
from core.llm import LLMResult
from test_briefing import Base

STAMP = "2026-11-30T10:00:00Z"


def payload(prompt):
    return json.loads(prompt.split("\nDATA\n", 1)[1])


def messages(data):
    return [m for g in data["groups"] for m in g["messages"]]


class MeetingProgress(Base):
    def setUp(self):
        super().setUp()
        self.config["storage"].update(db_path=str(self.db.db_path), backup_dir=str(self.db.backup_dir),
                                      transcripts_dir=str(self.root / "raw"), export_dir=str(self.root / "out"))
        self.model = self.config["llm"]["models"]["a"]
        self.model["limits"]["rpd"] = 100
        self.model["chunk"]["output_tokens"] = 60  # At most two statements per prompt.
        self.config["llm"]["max_validation_retries"] = 0

    def cli(self, *args):
        cfg = self.root / "config.yaml"
        cfg.write_text(yaml.safe_dump(self.config), encoding="utf-8")
        out = io.StringIO()
        with patch("sys.argv", ["app.py", "--config", str(cfg), *args]), redirect_stdout(out):
            app.main()
        return out.getvalue()

    def meeting(self, body, file="F", when=STAMP):
        self.db.upsert_transcript(file, "Planning", when, "Synthetic transcript")
        self.db.save_transcript_extraction(file, body)

    def export(self):
        out = self.root / "out"
        before = set(out.glob("B-*.txt"))
        self.cli("export", "--no-copy", "--no-sync")
        new, = set(out.glob("B-*.txt")) - before
        return payload(new.read_text(encoding="utf-8"))

    def apply_reply(self, data, *flags, **sections):
        reply = self.root / "reply.json"
        reply.write_text(self.reply(data["batch_id"], **sections), encoding="utf-8")
        return self.cli("apply", "--file", str(reply), *flags)

    def pending(self):
        return [i.text for g in groups.build_groups(self.db) for i in g.items]

    def status(self, file="F"):
        return self.db.get_transcript_by_id(file)["status"]

    def test_manual_export_partial_apply_restart_duplicate_text_and_undo(self):
        self.meeting("summary: Opening\nmy_action_items:\n- task: Ship\n- task: Ship\nopen_questions: ['When?']\n")
        first = self.export()
        duplicate = self.export()
        self.assertEqual([m["text"] for m in messages(first)], ["Opening", "task: Ship"])
        answer = {"new_tasks": [self.ask(evidence=["m2"])]}
        with self.assertRaises(SystemExit):
            self.apply_reply(first, **answer)  # Missing summary: strict abort.
        self.apply_reply(first, "--dry-run", "--salvage", **answer)
        self.assertEqual((len(self.pending()), len(self.db.get_tasks())), (4, 0))
        self.apply_reply(first, "--salvage", **answer)
        self.assertEqual(self.pending(), ["Opening", "task: Ship", "When?"])
        self.assertEqual(self.db.get_tasks()[0]["sources"], ["transcript:F"])
        # Loss of the apply acknowledgement, or a second previously exported copy.
        for old in (first, duplicate):
            with self.assertRaises(SystemExit):
                self.apply_reply(old, new_tasks=[self.ask(title="Should not exist", evidence=["m2"])],
                                 ignored={"handled": ["m1"]})
        self.assertEqual(len(self.db.get_tasks()), 1)
        current = self.export()
        self.assertEqual([m["text"] for m in messages(current)], ["Opening", "task: Ship"])
        self.apply_reply(current, dismissed=[{"a": "m2", "why": "no_ask"}], ignored={"handled": ["m1"]})
        last = self.export()
        self.assertEqual([m["text"] for m in messages(last)], ["When?"])
        self.apply_reply(last, ignored={"handled": ["m1"]})
        self.assertEqual(self.status(), "bundled")
        self.cli("undo")
        self.assertEqual((self.status(), self.pending()), ("partially_bundled", ["When?"]))

    def test_new_version_and_explicit_rebuild_not_an_unchanged_resave(self):
        v1 = "summary: One\ndecisions: [Two, Three, Four]\n"
        self.meeting(v1)
        first = self.export()
        self.apply_reply(first, ignored={"handled": ["m1", "m2"]})
        old = self.export()
        self.db.save_transcript_extraction("F", v1)
        self.assertEqual(self.pending(), ["Three", "Four"])
        self.db.save_transcript_extraction("F", "summary: New\ndecisions: [Changed, More]\n")
        with self.assertRaises(SystemExit):
            self.apply_reply(old, new_tasks=[self.ask(evidence=["m1"])], ignored={"handled": ["m2"]})
        self.assertEqual((self.pending(), self.db.get_tasks()), (["New", "Changed", "More"], []))
        first = self.export()
        self.apply_reply(first, new_tasks=[self.ask(evidence=["m1"])], ignored={"handled": ["m2"]})
        self.cli("reset-tasks", "--yes")
        self.assertEqual((self.pending(), self.db.get_tasks()), (["New", "Changed", "More"], []))

    def test_later_alias_reads_its_own_statement(self):
        self.config["user"]["aliases"] = ["Samuel"]
        self.meeting("summary: Start\ndecisions: [Approve]\nwaiting_on_others: ['Client will send Samuel the plan']\n")
        self.model["chunk"]["output_tokens"] = 30
        self.apply_reply(self.export(), ignored={"handled": ["m1"]})
        current = self.export()
        self.assertIn("Samuel", messages(current)[0]["text"])
        self.apply_reply(current, waiting_on_others=[{"who": "Client", "what": "plan", "evidence": ["m1"]}])
        with self.db.connect() as c:
            self.assertEqual(tuple(c.execute("SELECT who,title,sources_json FROM notes").fetchone()),
                             ("Client", "plan", '["transcript:F"]'))
        self.assertEqual(self.pending(), ["Approve"])

    def automatic(self, generate):
        from types import SimpleNamespace
        client = SimpleNamespace(spec=models.load_profile(self.config)["briefing"],
                                 count_tokens=groups.estimate_tokens, generate=generate)
        with patch("core.llm.LLMClient", return_value=client):
            return self.cli("auto", "--no-sync")

    def test_automatic_salvage_continues_unsent_and_retries_only_unresolved(self):
        self.meeting("summary: First\ndecisions: [Second, Third, Fourth, Fifth]\n")
        self.chat(1, "ordinary chat")
        seen = []

        def respond(history, **_):
            data = payload(history[0][1])
            if "groups" not in data:
                return LLMResult('{"verdicts":[]}')
            ms = messages(data)
            seen.extend(m["text"] for m in ms)
            valid = [m["a"] for m in ms if m["text"] != "Second" or seen.count("Second") > 1]
            return LLMResult(self.reply(data["batch_id"], ignored={"handled": valid}))

        self.automatic(respond)
        self.assertEqual(self.pending(), ["Second"])
        self.automatic(respond)
        self.assertCountEqual(seen, ["First", "Second", "Third", "Fourth", "Fifth", "ordinary chat", "Second"])
        self.assertEqual((self.status(), self.pending()), ("bundled", []))

    def test_nonfitting_single_statement_stays_pending_without_starving_others(self):
        huge = "substantive remark " * 3000
        self.meeting(yaml.safe_dump({"summary": huge, "decisions": ["Fits"]}))
        self.meeting("Short", file="G")
        self.model["chunk"]["input_tokens"] = 10500
        seen = []

        def respond(history, **_):
            data = payload(history[0][1])
            ms = messages(data)
            seen.extend(m["text"] for m in ms)
            self.assertLessEqual(groups.estimate_tokens(history[0][1]), self.model["chunk"]["input_tokens"])
            return LLMResult(self.reply(data["batch_id"], ignored={"handled": [m["a"] for m in ms]}))

        out = self.automatic(respond)
        self.assertIn("remains pending", out)
        self.assertCountEqual(seen, ["Fits", "Short"])
        self.assertEqual((self.status(), self.status("G"), self.pending()), ("partially_bundled", "bundled", [huge]))
        self.model["chunk"]["input_tokens"] = 40000
        self.automatic(respond)
        self.assertEqual(seen.count(huge), 1)
        self.assertEqual(self.status(), "bundled")

    def test_capture_the_actual_rendered_version_and_union_disjoint_exports(self):
        self.meeting("summary: Before\ndecisions: [One, Two, Three]\n")
        old = groups.plan_chunks(groups.build_groups(self.db), 50000, 60)[0]
        self.db.save_transcript_extraction("F", "summary: After\ndecisions: [Four, Five, Six]\n")

        def export_planned(chunk):
            return payload(extract.fit_chunk(self.db, self.config, chunk, limit=60000,
                                             count_tokens=groups.estimate_tokens)[1])

        stale = export_planned(old)  # A pending export was still being rendered during an edit.
        self.assertEqual(messages(stale)[0]["text"], "Before")
        with self.assertRaises(SystemExit):
            self.apply_reply(stale, new_tasks=[self.ask(evidence=["m1"])], ignored={"handled": ["m2"]})
        self.assertEqual(self.db.get_tasks(), [])
        a, b = map(export_planned, groups.plan_chunks(groups.build_groups(self.db), 50000, 60))
        for data in (b, a):  # Both were exported before either response came back.
            self.apply_reply(data, ignored={"handled": ["m1", "m2"]})
        self.assertEqual(self.status(), "bundled")

    def test_pre_upgrade_meeting_export_refuses_without_reopening_history(self):
        self.meeting("summary: New\ndecisions: [More]\n")
        self.meeting("Historical", file="old")
        chat = self.chat(1, "ordinary legacy chat")
        with self.db.connect() as c:
            c.execute("UPDATE transcripts SET status='bundled' WHERE file_id='old'")
            c.execute("INSERT INTO batches VALUES (?, ?, ?, ?, ?)",
                      ("B-legacy-raw", json.dumps({"c1": chat}), json.dumps({chat: "1"}), "[]", STAMP))
            c.execute("INSERT INTO batches VALUES (?, ?, ?, ?, ?)",
                      ("B-legacy", '{"m1":"transcript:F"}', json.dumps({"transcript:F": STAMP}), "[]", STAMP))
        self.apply_reply({"batch_id": "B-legacy-raw"}, ignored={"handled": ["c1"]})
        with self.assertRaises(SystemExit):
            self.apply_reply({"batch_id": "B-legacy"}, new_tasks=[self.ask(evidence=["m1"])])
        self.assertEqual((self.db.get_tasks(), self.pending(), self.status("old")), ([], ["New", "More"], "bundled"))

    def test_partial_claim_fences_old_writers_and_archives_only_overlapping_open_exports(self):
        self.meeting("summary: Start\ndecisions: [First, Later]\n")
        with self.db.connect() as c:
            for bid, source in (("B-outstanding", "transcript:F"), ("B-history", "transcript:F"),
                                ("B-other-file", "transcript:G"), ("B-raw", "gmail:mail")):
                a = "e1" if bid == "B-raw" else "m1"
                c.execute("INSERT INTO batches VALUES (?, ?, ?, ?, ?)",
                          (bid, json.dumps({a: source}), json.dumps({source: STAMP}), "[]", STAMP))
            # A historical applied batch. Its record is not a pending export.
            c.execute("INSERT INTO patch_logs (batch_id,applied_at,backup_path,patch_yaml,summary_json) "
                      "VALUES ('B-history', ?, '', '{}', '{}')", (STAMP,))
            original = tuple(c.execute("SELECT aliases_json,versions_json,needs_json,created_at FROM batches "
                                       "WHERE id='B-outstanding'").fetchone())
        current = self.export()
        with self.db.connect() as c:
            # Both strict and salvage on the old binary require an exact manifest at the wire ID.
            self.assertIsNone(c.execute("SELECT 1 FROM batches WHERE id=?", (current["batch_id"],)).fetchone())
        self.apply_reply(current, ignored={"handled": ["m1", "m2"]})
        with self.db.connect() as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM transcripts WHERE status='extracted'").fetchone()[0], 0)
            self.assertIsNone(c.execute("SELECT 1 FROM batches WHERE id='B-outstanding'").fetchone())
            self.assertEqual(tuple(c.execute("SELECT aliases_json,versions_json,needs_json,created_at FROM batches "
                                             "WHERE id='superseded-meeting/B-outstanding'").fetchone()), original)
            self.assertEqual(c.execute("SELECT COUNT(*) FROM batches WHERE id IN ('B-history','B-other-file','B-raw')").fetchone()[0], 3)
            self.assertIsNone(c.execute("SELECT 1 FROM patch_logs WHERE batch_id='B-outstanding'").fetchone())
        self.assertEqual(self.pending(), ["Later"])
        self.cli("undo")
        self.assertEqual(self.pending(), ["Start", "First", "Later"])
        with self.db.connect() as c:
            self.assertEqual(tuple(c.execute("SELECT aliases_json,versions_json,needs_json,created_at FROM batches "
                                             "WHERE id='B-outstanding'").fetchone()), original)

    def test_a_late_legacy_registration_cannot_reenter_a_claimed_partial_or_finished_file(self):
        import sqlite3

        self.meeting("summary: Start\ndecisions: [First, Finish]\n")

        def register(file, name):
            # Exact public shape written by the baseline fit_chunk after token counting.
            src = f"transcript:{file}"
            with self.db.connect() as c:
                c.execute("INSERT INTO batches(id,aliases_json,versions_json,needs_json,created_at) "
                          "VALUES (?, ?, ?, ?, ?)", (name, json.dumps({"m1": src}), json.dumps({src: STAMP}),
                                                     "[]", STAMP))

        for i, want_status in enumerate(("partially_bundled", "bundled")):
            current = self.export()
            self.apply_reply(current, ignored={"handled": [m["a"] for m in messages(current)]})
            self.assertEqual(self.status(), want_status)
            with self.assertRaisesRegex(sqlite3.IntegrityError, "updated"):
                register("F", f"B-late-{i}")
        # The local guard is prospective, not a ban on opening old ordinary workspaces.
        self.meeting("Other file", file="G")
        register("G", "B-ordinary-legacy")
