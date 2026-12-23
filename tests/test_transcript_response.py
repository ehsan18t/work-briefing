"""New transcript replies must establish that every result section was considered."""
from __future__ import annotations

import json
import uuid
from contextlib import redirect_stdout
from io import StringIO
from types import SimpleNamespace
from unittest.mock import Mock, patch

import yaml

import app
import test_hosted
from core import groups, models, transcripts
from core.llm import LLMResult
from test_briefing import Base


def reply(**changes):
    data = {"file_id": "F", "summary": "Greetings only.", **{k: [] for k in transcripts.LIST_FIELDS}}
    return yaml.safe_dump({**data, **changes})


class TranscriptResponse(Base):
    def setUp(self):
        super().setUp()
        self.config["storage"].update(extracted_dir=str(self.root / "out"), transcripts_dir=str(self.root / "docs"))
        self.db.upsert_transcript("F", "Meeting", "2026-12-08T10:00:00Z", "Ana: hi")
        self.enterContext(redirect_stdout(StringIO()))

    def test_require_explicit_sections_before_acceptance(self):
        complete = yaml.safe_load(reply())
        for key in complete:
            with self.subTest(missing=key), self.assertRaises(transcripts.TranscriptError):
                transcripts.parse_extraction(yaml.safe_dump({k: v for k, v in complete.items() if k != key}))
            for bad in [None, False, 0, {}, "", "  ", *(["none"] if key in transcripts.LIST_FIELDS else [[]])]:
                with self.subTest(key=key, bad=bad), self.assertRaises(transcripts.TranscriptError):
                    transcripts.parse_extraction(reply(**{key: bad}))
        self.assertEqual(transcripts.parse_extraction(reply(), "F"), ("F", complete))

    def test_reject_incomplete_items_and_malformed_metadata(self):
        for key, value in (
            ("my_action_items", [{}]), ("my_action_items", ["task"]), ("my_action_items", [{"task": " "}]),
            ("waiting_on_others", [{"item": False}]), ("decisions", [None]), ("open_questions", [7]),
            ("my_action_items", [{"task": "Call", "due": "2026-02-30"}]),
            ("waiting_on_others", [{"item": "Call", "owner": []}]),
            ("meeting_title", {}), ("meeting_date", "2026-02-30"),
        ):
            with self.subTest(key=key, value=value), self.assertRaises(transcripts.TranscriptError):
                transcripts.parse_extraction(reply(**{key: value}))
        raw = reply(my_action_items=[{"task": "Call", "due": None}], waiting_on_others=[{"item": "Send"}])
        self.assertEqual(transcripts.parse_extraction(raw + "meeting_date: 2026-12-08\n")[0], "F")

    def test_incomplete_later_part_is_not_merged_as_an_empty_result(self):
        target = self.db.get_pending_transcripts()[0]
        target["raw_markdown"] = "Ana: hi\n" * 200
        generate = Mock(side_effect=[reply(), "file_id: F"])
        with self.assertRaisesRegex(transcripts.TranscriptError, "summary"):
            transcripts.extract_transcript(target, {}, max_tokens=200, retries=0, generate=generate)
        self.assertEqual(generate.call_count, 2)

    def test_manual_rejection_does_not_save_or_replace_an_extraction(self):
        args = SimpleNamespace(file=self.root / "reply.yaml")
        args.file.write_text("file_id: F", encoding="utf-8")
        with self.assertRaises(SystemExit) as error:
            app.cmd_apply_transcript(args, self.config, self.db)
        self.assertEqual(error.exception.code, 1)
        self.assertEqual(len(self.db.get_pending_transcripts()), 1)
        self.assertFalse((self.root / "out").exists())
        args.file.write_text(reply(), encoding="utf-8")
        app.cmd_apply_transcript(args, self.config, self.db)
        prior = self.db.get_transcript_by_id("F")
        self.assertEqual(prior["status"], "extracted")
        args.file.write_text(reply(open_questions=None), encoding="utf-8")
        with self.assertRaises(SystemExit):
            app.cmd_apply_transcript(args, self.config, self.db)
        self.assertEqual(self.db.get_transcript_by_id("F"), prior)
        self.assertEqual(yaml.safe_load(next((self.root / "out").glob("*.yaml")).read_text()), yaml.safe_load(reply()))

    def test_cli_exhaustion_leaves_work_pending_then_correction_succeeds(self):
        self.config["llm"]["max_validation_retries"] = 1
        client = SimpleNamespace(spec=models.load_profile(self.config)["transcript"], count_tokens=groups.estimate_tokens,
                                 generate=Mock(side_effect=[LLMResult("file_id: F"), LLMResult(reply(decisions=None))]))
        args = SimpleNamespace(profile=None, dry_run=False, no_sync=True, skip_transcripts=False,
                               max_transcripts=None, from_date=None, to_date=None)
        with patch("core.llm.LLMClient", return_value=client):
            app.cmd_auto(args, self.config, self.db)
        self.assertEqual(client.generate.call_count, 2)
        self.assertIn("summary", client.generate.call_args.args[0][-1][1])
        self.assertEqual(len(self.db.get_pending_transcripts()), 1)
        self.assertFalse((self.root / "out").exists())
        client.generate.side_effect = [LLMResult(reply(decisions=False)), LLMResult(reply())]
        app.extract_pending_transcripts(self.db.get_pending_transcripts(), self.config, self.db, client, 1)
        self.assertEqual(client.generate.call_count, 4)
        self.assertEqual(self.db.get_pending_transcripts(), [])
        self.assertEqual(yaml.safe_load(self.db.get_transcript_by_id("F")["extracted_yaml"]), yaml.safe_load(reply()))

    def test_hosted_checkpoint_and_fresh_run(self):
        job = test_hosted.JobRun()
        job.setUp()
        job.enable_ai()
        job.env.update(BRIEFING_SKIP_BRIEFING="true")
        job.remote.execute("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,status,updated_at) "
                           "VALUES ('F','Meeting','2026-12-08T10:00:00Z','Ana: hi','pending_extraction','x')")
        result = "file_id: F"

        class Model:
            def __init__(self, spec, counter, **_):
                self.spec = spec
                self.counter = counter

            def generate(self, messages, *, step):
                return LLMResult(result)

        with patch("core.llm.LLMClient", Model):
            self.assertEqual(job.run_job(lambda *a, **kw: set())[0], 0)
            row = job.remote.execute("SELECT status, extracted_yaml FROM transcripts")[0]
            self.assertEqual(row["status"], "pending_extraction")
            self.assertFalse(row["extracted_yaml"])
            self.assertEqual(json.loads(job.run_row()["sources_json"])["ai"]["state"], "partial")
            job.run_id = job.env["BRIEFING_RUN_ID"] = str(uuid.uuid4())
            job.remote.execute("INSERT INTO runs(id,trigger,state,created_at) VALUES (?,'web','dispatched','x')",
                               (job.run_id,))
            result = reply()
            self.assertEqual(job.run_job(lambda *a, **kw: set())[0], 0)
            row = job.remote.execute("SELECT status, extracted_yaml FROM transcripts")[0]
            self.assertEqual(row["status"], "extracted")
            self.assertEqual(yaml.safe_load(row["extracted_yaml"]), yaml.safe_load(reply()))
