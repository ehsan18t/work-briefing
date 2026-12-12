"""Hosted stage quotas with the real snapshot, extraction, and review paths."""
import json
import unittest
import uuid
from unittest.mock import patch

import test_hosted
from core import extract
from core.groups import estimate_tokens
from core.llm import LLMResult
from core.models import DailyLimitReached
from jobs.refresh import REVIEW_PENDING
from test_transcript_response import reply


class StageQuota(unittest.TestCase):
    def setUp(self):
        self.job = test_hosted.JobRun()
        self.job.setUp()
        self.job.env.update(GEMINI_API_KEY="offline", BRIEFING_SKIP_BRIEFING="false")
        self.sql = self.job.remote.execute
        self.settings = json.loads(self.sql("SELECT data_json FROM settings")[0]["data_json"])
        self.settings["llm"]["profile"] = "daily"
        self.sql("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,status,updated_at) "
                 "VALUES ('F','Meeting','2026-12-08T10:00:00Z','Ana: hi','pending_extraction','x')")
        self.calls = []

    def raw(self):
        self.sql("INSERT INTO raw_items(source_key,source_type,thread_id,container,item_timestamp,"
                 "modified_token,payload_json,processed,fetched_at) "
                 "VALUES ('chat:m1','chat','t','Team','2026-12-08T10:00:00Z','m',?,0,'x')",
                 (json.dumps({"text": "Check the plan", "sender": "Ana"}),))

    def run_stage(self, *, spent=(), transcript_error=None, transcript_replies=None,
                  before_briefing=None, exhaust_after_transcript=False):
        self.sql("UPDATE settings SET data_json=?", (json.dumps(self.settings),))
        calls = self.calls

        class Model:
            def __init__(self, spec, counter):
                self.spec = spec

            count_tokens = staticmethod(estimate_tokens)

            def generate(self, history, *, step, **kwargs):
                if step == "transcript":
                    calls.append("transcript")
                    if transcript_error:
                        raise transcript_error
                    if transcript_replies:
                        outcome = next(transcript_replies)
                        if isinstance(outcome, Exception):
                            raise outcome
                        return outcome
                    return LLMResult(reply())
                if before_briefing:
                    before_briefing()
                data = json.loads(history[0][1].split("\nDATA\n", 1)[1])
                if "groups" not in data:
                    calls.append("review")
                    return LLMResult('{"verdicts":[{"id":"T-001","verdict":"keep"}]}')
                calls.append("briefing")
                messages = [m["a"] for g in data["groups"] for m in g["messages"]]
                return LLMResult(json.dumps({"batch_id": data["batch_id"], **{s: [] for s in extract.SECTIONS},
                                             "ignored": {"handled": messages}}))

        def left(counter, spec):
            if exhaust_after_transcript and spec.name == "flash-lite" and "transcript" in calls:
                return 0
            return 0 if spec.name in spent else 10

        with patch("core.llm.LLMClient", Model), patch("core.models.DailyCounter.left", left):
            code, output = self.job.run_job(lambda *a, **kw: set())
        self.assertEqual(code, 0, output)
        row = self.job.run_row()
        self.counts = json.loads(row["counts_json"])
        ai = json.loads(row["sources_json"])["ai"]
        if ai["state"] != "ok":
            self.assertEqual(row["state"], "partial")
        return ai["state"]

    def test_exhausted_transcript_model_does_not_block_raw_or_extracted_work(self):
        self.raw()
        self.sql("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,extracted_yaml,status,updated_at) "
                 "VALUES ('G','Ready','2026-12-08T10:00:00Z','body','summary: Ready','extracted','x')")
        self.assertEqual(self.run_stage(spent={"flash-lite"}), "quota")
        self.assertEqual(self.calls, ["briefing"])
        self.assertEqual((self.counts["pending_ai"], self.counts["pending_transcripts"]), (0, 1))
        self.assertEqual(self.sql("SELECT processed FROM raw_items"), [{"processed": 1}])
        self.assertEqual(self.sql("SELECT status FROM transcripts WHERE file_id='G'"), [{"status": "bundled"}])

    def test_partial_transcript_is_checkpointed_before_briefing_and_resumed_next_run(self):
        from test_transcript_part_resume import BODY, result

        self.raw()
        self.settings["llm"]["models"]["flash-lite"]["chunk"]["input_tokens"] = 2010
        self.sql("UPDATE transcripts SET raw_markdown=?", (BODY,))
        parts = "SELECT value FROM sync_state WHERE key='transcript_parts:F'"

        def saved():
            self.assertIn("First", self.sql(parts)[0]["value"])
            self.assertFalse(self.sql("SELECT extracted_yaml FROM transcripts")[0]["extracted_yaml"])

        replies = iter([result("First"), DailyLimitReached(), result("Second"), result("Third")])
        self.assertEqual(self.run_stage(transcript_replies=replies, before_briefing=saved), "quota")
        self.assertEqual(self.calls, ["transcript", "transcript", "briefing"])
        self.job.run_id = self.job.env["BRIEFING_RUN_ID"] = str(uuid.uuid4())
        self.sql("INSERT INTO runs(id,trigger,state,created_at) VALUES (?,'web','dispatched','now')",
                 (self.job.run_id,))
        self.calls.clear()
        self.assertEqual(self.run_stage(transcript_replies=replies), "ok")
        self.assertEqual(self.calls, ["transcript", "transcript", "briefing"])
        self.assertEqual(self.sql(parts), [])
        self.assertIn("First Second Third", self.sql("SELECT extracted_yaml FROM transcripts")[0]["extracted_yaml"])

    def test_exhausted_briefing_still_saves_transcripts(self):
        self.assertEqual(self.run_stage(spent={"flash"}), "quota")
        self.assertEqual(self.calls, ["transcript"])
        self.assertEqual(self.sql("SELECT status FROM transcripts"), [{"status": "extracted"}])
        self.assertEqual((self.counts["pending_ai"], self.counts["pending_transcripts"]), (1, 0))

    def test_exhausted_alias_is_not_retried(self):
        self.raw()
        models = self.settings["llm"]["models"]
        models["flash"]["id"] = models["flash-lite"]["id"]
        self.assertEqual(self.run_stage(transcript_error=DailyLimitReached()), "quota")
        self.assertEqual(self.calls, ["transcript"])
        self.assertEqual(self.counts["pending_ai"], 1)

    def test_exhausted_alias_is_skipped_before_any_generation(self):
        self.raw()
        models = self.settings["llm"]["models"]
        models["flash"]["id"] = models["flash-lite"]["id"]
        self.assertEqual(self.run_stage(spent={"flash-lite"}), "quota")
        self.assertEqual(self.calls, [])

    def test_last_transcript_call_uses_the_final_request_for_a_shared_model(self):
        models = self.settings["llm"]["models"]
        models["flash"]["id"] = models["flash-lite"]["id"]
        self.assertEqual(self.run_stage(exhaust_after_transcript=True), "quota")
        self.assertEqual(self.calls, ["transcript"])
        self.assertEqual(self.counts["pending_ai"], 1)

    def test_briefing_outage_takes_precedence_over_transcript_quota(self):
        self.raw()
        with patch("app.process_chunk", side_effect=RuntimeError("503 UNAVAILABLE")):
            self.assertEqual(self.run_stage(transcript_error=DailyLimitReached()), "failed")
        self.assertEqual((self.counts["pending_ai"], self.counts["pending_transcripts"]), (1, 1))

    def test_unusable_extraction_is_not_charged_to_an_idle_briefing_stage(self):
        with patch("app.extract_pending_transcripts", return_value=None):
            self.assertEqual(self.run_stage(spent={"flash"}), "partial")
        self.assertEqual(self.calls, [])
        self.assertEqual((self.counts["pending_ai"], self.counts["pending_transcripts"]), (0, 1))

    def test_both_spent_do_not_brief(self):
        self.raw()
        self.assertEqual(self.run_stage(spent={"flash-lite", "flash"}), "quota")
        self.assertEqual(self.calls, [])

    def test_explicit_skip_is_respected_when_transcript_limit_hits(self):
        self.raw()
        self.job.env["BRIEFING_SKIP_BRIEFING"] = "true"
        self.assertEqual(self.run_stage(transcript_error=DailyLimitReached()), "quota")
        self.assertEqual(self.calls, ["transcript"])

    def test_review_can_run_without_a_new_chunk(self):
        test_hosted.add_task(self.job.remote, "T-001", "Share blueprint")
        self.sql("INSERT INTO sync_state(key,value) VALUES (?, '1')", (REVIEW_PENDING,))
        self.assertEqual(self.run_stage(transcript_error=DailyLimitReached()), "quota")
        self.assertEqual(self.calls, ["transcript", "review"])
        self.assertEqual(self.sql("SELECT value FROM sync_state WHERE key=?", (REVIEW_PENDING,)), [{"value": "0"}])

    def test_outage_is_not_a_quota_error(self):
        self.raw()
        self.assertEqual(self.run_stage(transcript_error=RuntimeError("503 UNAVAILABLE")), "failed")
        self.assertEqual(self.calls, ["transcript"])
