"""Recovery through the normal automatic extractor and hosted snapshot checkpoint."""
import json
import uuid
from contextlib import redirect_stdout
from dataclasses import replace
from io import StringIO
from types import SimpleNamespace
from unittest.mock import Mock, patch

import yaml

import app
import test_hosted
from core import transcripts
from core.db import WorkspaceDB
from core.llm import LLMResult
from core.models import DailyLimitReached
from test_briefing import Base
from test_transcript_response import reply

STAMP = "2026-12-08T10:00:00Z"
BODY = "Ana: first private line\nBen: second private line\nAna: third private line"


def result(summary, **changes):
    return LLMResult(reply(summary=summary, decisions=["Same"], **changes))


class PartResume(Base):
    def setUp(self):
        super().setUp()
        self.enterContext(redirect_stdout(StringIO()))
        self.config["storage"]["extracted_dir"] = str(self.root / "out")
        self.db.upsert_transcript("F", "Meeting", STAMP, BODY)

    def extract(self, responses, *, retries=0, budget=10):
        self.db = WorkspaceDB(self.root / "w.db", self.root / "backups")
        self.generate = Mock(side_effect=responses)
        client = SimpleNamespace(spec=SimpleNamespace(chunk_input=2000 + budget), generate=self.generate)
        app.extract_pending_transcripts(self.db.get_pending_transcripts(), self.config, self.db, client, retries)

    def interrupt(self):
        with self.assertRaises(DailyLimitReached):
            self.extract([result("One", prompt="not stored"), DailyLimitReached()])
        self.assertIsNone(self.db.get_transcript_by_id("F")["extracted_yaml"])
        self.assertFalse((self.root / "out").exists())
        saved = self.db.get_transcript_parts("F")
        self.assertIn("One", saved)
        for private in ("private line", "not stored", "My Email"):
            self.assertNotIn(private, saved)
        return saved

    def test_daily_budget_smaller_than_one_file_and_later_file(self):
        self.db.upsert_transcript("G", "Later", "2026-12-09T10:00:00Z", "Hi")
        self.interrupt()
        with self.assertRaises(DailyLimitReached):
            self.extract([result("Two"), DailyLimitReached()])
        self.assertIn("second private", self.generate.call_args_list[0].args[0][0][1])
        self.extract([result("Three"), result("Later", file_id="G")])
        self.assertIn("third private", self.generate.call_args_list[0].args[0][0][1])
        self.assertEqual(self.db.get_pending_transcripts(), [])
        self.assertIsNone(self.db.get_transcript_parts("F"))
        final = yaml.safe_load(self.db.get_transcript_by_id("F")["extracted_yaml"])
        self.assertEqual(final["summary"], "One Two Three")
        self.assertEqual(final["decisions"], ["Same"])
        self.assertEqual(len(list((self.root / "out").glob("*.yaml"))), 2)

    def test_invalid_retries_do_not_advance_or_block_later_file(self):
        saved = self.interrupt()
        self.db.upsert_transcript("G", "Later", "2026-12-09T10:00:00Z", "Hi")
        self.extract([LLMResult("file_id: F"), result("Wrong", file_id="G"), result("Later", file_id="G")], retries=1)
        self.assertEqual(saved, self.db.get_transcript_parts("F"))
        self.assertEqual(self.db.get_transcript_by_id("G")["status"], "extracted")
        self.extract([LLMResult("invalid"), result("Two"), result("Three")], retries=1)
        self.assertIn("second private", self.generate.call_args_list[0].args[0][0][1])
        self.assertEqual(len(self.generate.call_args_list[1].args[0]), 3)
        self.assertIsNone(self.db.get_transcript_parts("F"))

    def test_restart_on_changed_prompt_source_split_or_damaged_parts(self):
        saved = self.interrupt()
        for change in ("prompt", "source", "title", "revision", "budget", "syntax", "value", "count"):
            with self.subTest(change=change):
                self.config["projects"] = [{"name": "New"}] if change == "prompt" else []
                with self.db.connect() as conn:
                    conn.execute("UPDATE transcripts SET raw_markdown = ?, title = ?, modified_time = ?",
                                 (BODY + ("!" if change == "source" else ""),
                                  "Other" if change == "title" else "Meeting",
                                  "2026-12-10T10:00:00Z" if change == "revision" else STAMP))
                digest, parts = json.loads(saved)
                value = {"syntax": "{", "value": saved.replace("One", "Bad"),
                         "count": json.dumps([digest, parts * 3])}.get(change, saved)
                self.db.save_transcript_parts(self.db.get_pending_transcripts()[0], value)
                with self.assertRaises(DailyLimitReached):
                    self.extract([DailyLimitReached()], budget=11 if change == "budget" else 10)
                self.assertIn("first private", self.generate.call_args.args[0][0][1])

    def test_skip_before_part_write_and_replacement_before_final_write(self):
        def skip(*args, **kwargs):
            self.db.mark_transcript_skipped("F")
            return result("Stale")

        self.extract(skip)
        self.assertEqual(self.generate.call_count, 1)
        self.assertEqual(self.db.get_transcript_by_id("F")["status"], "skipped")
        self.assertIsNone(self.db.get_transcript_parts("F"))
        self.db.upsert_transcript("F", "Meeting", "2026-12-09T10:00:00Z", BODY)
        self.interrupt()

        def replace_source(messages, **kwargs):
            if "third private" in messages[0][1]:
                self.db.upsert_transcript("F", "New", "2026-12-10T10:00:00Z", "new")
            return result("Stale")

        self.extract(replace_source)
        self.assertEqual(self.generate.call_count, 2)
        self.assertEqual(self.db.get_pending_transcripts()[0]["title"], "New")
        self.assertIsNone(self.db.get_transcript_parts("F"))
        self.assertFalse((self.root / "out").exists())

    def test_bounded_cache_does_not_truncate_final_extraction(self):
        with patch.object(transcripts, "_MAX_CHECKPOINT_BYTES", 512):
            self.interrupt()
            self.extract([result("X" * 1000), result("Three")])
        self.assertIn("X" * 1000, self.db.get_transcript_by_id("F")["extracted_yaml"])

    def test_overflow_yields_to_later_work_and_completes_when_budget_recovers(self):
        with patch.object(transcripts, "_MAX_CHECKPOINT_BYTES", 512):
            self.db.upsert_transcript("F", "Meeting", "2026-12-09T10:00:00Z", BODY + "\nAda: fourth private line")
            self.db.upsert_transcript("G", "Later", "2026-12-10T10:00:00Z", "Hi")
            self.interrupt()
            big = "X" * 320
            with self.assertRaises(DailyLimitReached):
                self.extract([result(big), DailyLimitReached()])
            self.assertIn("second private", self.generate.call_args_list[0].args[0][0][1])
            self.assertLessEqual(len(self.db.get_transcript_parts("F").encode()), 512)
            with self.assertRaises(DailyLimitReached):
                self.extract([result("Later", file_id="G"), DailyLimitReached()])
            self.assertEqual(self.db.get_transcript_by_id("G")["status"], "extracted")
            self.assertEqual(self.db.get_transcript_by_id("F")["status"], "pending_extraction")
            self.assertIsNone(self.db.get_transcript_by_id("F")["extracted_yaml"])
            self.extract([result(big), result("Three"), result("Four")])
            row = self.db.get_transcript_by_id("F")
            self.assertEqual(yaml.safe_load(row["extracted_yaml"])["summary"], f"One {big} Three Four")
            self.assertIsNone(self.db.get_transcript_parts("F"))

    def test_oversized_first_parts_rotate_and_respect_the_window(self):
        self.db.upsert_transcript("G", "Later", "2026-12-10T10:00:00Z", BODY)
        with patch.object(transcripts, "_MAX_CHECKPOINT_BYTES", 512):
            for file_id in ("F", "G", "F", "G"):
                with self.assertRaises(DailyLimitReached):
                    self.extract([result("X" * 700, file_id=file_id), DailyLimitReached()])
                self.assertIn("first private", self.generate.call_args_list[0].args[0][0][1])
                self.assertEqual(self.db.get_pending_transcripts()[-1]["file_id"], file_id)
                self.assertLessEqual(len(self.db.get_transcript_parts(file_id).encode()), 512)
            self.assertEqual([t["file_id"] for t in self.db.get_pending_transcripts(to_iso="2026-12-09")], ["F"])
            self.assertFalse((self.root / "out").exists())

    def test_recheck_auto_skip_clears_only_matching_source(self):
        self.interrupt()
        old = self.db.get_pending_transcripts()[0]
        self.db.upsert_transcript("F", "New", "2026-12-09T10:00:00Z", BODY)
        current = self.interrupt()
        self.assertFalse(self.db.auto_skip_transcript(old, "stale"))
        self.assertEqual(self.db.get_transcript_parts("F"), current)
        app.cmd_recheck_transcripts(SimpleNamespace(), {"drive_transcripts": {"min_substantive_chars": 500}}, self.db)
        self.assertEqual(self.db.get_transcript_by_id("F")["status"], "auto_skipped")
        self.assertIsNone(self.db.get_transcript_parts("F"))

    def test_hosted_quota_round_trip(self):
        job = test_hosted.JobRun()
        job.setUp()
        job.enable_ai()
        job.env.update(BRIEFING_SKIP_BRIEFING="true")
        job.remote.execute("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,status,updated_at) "
                           "VALUES ('F','Meeting',?,?,'pending_extraction','x')", (STAMP, BODY))
        generate = Mock(side_effect=[result("One"), DailyLimitReached(), result("Two"), result("Three")])

        def model(spec, counter, **_):
            return SimpleNamespace(spec=replace(spec, chunk_input=2010), counter=counter, generate=generate)

        parts = "SELECT value FROM sync_state WHERE key = 'transcript_parts:F'"
        with patch("core.llm.LLMClient", model):
            self.assertEqual(job.run_job(lambda *a, **kw: set())[0], 0)
            self.assertEqual(json.loads(job.run_row()["sources_json"])["ai"]["state"], "quota")
            self.assertIn("One", job.remote.execute(parts)[0]["value"])
            row = job.remote.execute("SELECT status, extracted_yaml FROM transcripts")[0]
            self.assertEqual(row["status"], "pending_extraction")
            self.assertFalse(row["extracted_yaml"])
            job.run_id = job.env["BRIEFING_RUN_ID"] = str(uuid.uuid4())
            job.remote.execute("INSERT INTO runs(id,trigger,state,created_at) VALUES (?,'web','dispatched','x')",
                               (job.run_id,))
            self.assertEqual(job.run_job(lambda *a, **kw: set())[0], 0)
            self.assertIn("second private", generate.call_args_list[2].args[0][0][1])
            self.assertEqual(job.remote.execute(parts), [])
            row = job.remote.execute("SELECT status, extracted_yaml FROM transcripts")[0]
            self.assertEqual(row["status"], "extracted")
            self.assertEqual(yaml.safe_load(row["extracted_yaml"])["summary"], "One Two Three")
