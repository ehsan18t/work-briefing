"""The real single-file recipe against migrated SQLite, legacy extraction and synthetic attempt evidence.
No provider calls. Receipt table stands in for the separate hosted transaction/acknowledgement adapter.
"""
import hashlib
import json
import sqlite3
import time
import unittest
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from core import localtime, transcripts
from core.ai_work_units import PART_BYTES, SourceRef, freeze_work
from jobs.ai_client import Accepted, Lease, Receipt, Run
from jobs.hosted_transcript import HostedTranscriptRenderProof, RECIPE, prepare_transcript
from jobs.migrate import files, statements

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "ai" / "hosted_transcript_recipe.json").read_text())
T = FIXTURE["target"]
SPACE = FIXTURE["workspace"]
SETTINGS = FIXTURE["settings"]
RAW = """```yaml
file_id: fixture-F
meeting_title: Design sync
meeting_date: 2026-12-09
summary: Noa will bring amber samples.
decisions: [Use amber.]
my_action_items:
  - task: Bring samples
    quote: "Noa: I'll bring samples."
    due: null
waiting_on_others: []
open_questions: []
```
"""


class HostedTranscriptRecipe(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        for _, _, migration in files("workspace"):
            for sql in statements(migration):
                self.db.execute(sql)
        self.db.execute("INSERT INTO settings(id,version,data_json,updated_at) VALUES (1,2,?,'now')",
                        (json.dumps(SETTINGS),))
        self.db.execute("INSERT INTO transcripts(file_id,title,modified_time,raw_markdown,updated_at) "
                        "VALUES (:file_id,:title,:modified_time,:raw_markdown,'now')", T)
        self.run_ref = Run(SPACE, "fixture-run")
        # Model an already-verified grant by seeding a row, NOT by changing the current protected claim trigger.
        self.db.execute("INSERT INTO runs(id,trigger,state,created_at,claim_gen,ai_mode) "
                        "VALUES (?,'manual','running','now',2,'transcripts_only')", (self.run_ref.app_run_id,))
        self.db.execute("CREATE TABLE test_receipts(id TEXT PRIMARY KEY,unit TEXT NOT NULL UNIQUE)")
        self.unit = self.prepare()
        self.assertIsNotNone(self.unit)
        self.lease = Lease(self.run_ref, 2, int(time.time()*1000) + 60_000)
        self.receipt = Receipt(self.run_ref, 2, "fake-attempt", self.unit.work)
        self.proof = HostedTranscriptRenderProof(self.receipt, RECIPE, self.unit.message_sha256, 2, self.digest(RAW))
        self.response = Accepted(self.receipt, (("s1", self.unit.work.primary),), RAW)

    @staticmethod
    def digest(s):
        return hashlib.sha256(s.encode()).hexdigest()

    def prepare(self):
        def read(sql, args):
            return [dict(row) for row in self.db.execute(sql, args)]
        return prepare_transcript(read, SPACE, T["file_id"])

    @contextmanager
    def transaction(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.execute("COMMIT")
        except BaseException:
            self.db.execute("ROLLBACK")
            raise

    def apply(self, *, lease=None, mode="transcripts_only", response=None, proof=None):
        steps = self.unit.effect_steps(lease or self.lease, response or self.response, proof or self.proof, mode=mode)
        with self.transaction():
            for sql, args in steps:
                self.db.execute(sql, args)
            self.db.execute("INSERT INTO test_receipts(id,unit) VALUES (?,?)",
                            (self.receipt.attempt_id, self.unit.work.primary.unit_id))

    def row(self):
        return dict(self.db.execute("SELECT * FROM transcripts").fetchone())

    def test_golden_and_real_engine_parity(self):
        u = self.unit
        self.assertEqual(FIXTURE["expected_recipe_binding"],
                         dict(plan_id=u.work.primary.plan_id, unit_id=u.work.primary.unit_id, message_sha256=u.message_sha256))
        self.assertEqual(FIXTURE["recipe"], RECIPE)
        wire = json.dumps(u.messages(), ensure_ascii=False, separators=(",", ":"))
        self.assertEqual(self.digest(wire), u.message_sha256)
        self.assertIn("Wednesday 2026-12-09", wire)  # Crossed midnight in workspace zone.
        self.assertNotIn(T["raw_markdown"], repr(u))
        def reply(messages):
            self.assertEqual(messages, [("user", u.messages()[0]["content"])])
            return RAW
        with patch.object(localtime, "_zone", ZoneInfo(SETTINGS["user"]["timezone"])):
            original = transcripts.extract_transcript(T, SETTINGS["user"], max_tokens=4000, retries=0,
                                                      projects=SETTINGS["projects"], generate=reply)
        self.assertEqual(u.validate_accepted(self.response, self.proof), ({"yaml": original}, []))
        self.apply()
        self.assertEqual(self.row()["extracted_yaml"], original)
        self.assertEqual(self.row()["status"], "extracted")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM test_receipts").fetchone()[0], 1)
        self.assertIsNone(self.prepare())
        with self.assertRaises(sqlite3.DatabaseError):
            self.apply()
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM test_receipts").fetchone()[0], 1)

    def test_source_or_claim_races_leave_checkpoint_untouched(self):
        for sql in (
            "UPDATE transcripts SET modified_time='changed'",
            "UPDATE transcripts SET title='Edited'",
            "UPDATE transcripts SET raw_markdown='New bytes'",
            "UPDATE transcripts SET status='skipped'",
            "UPDATE transcripts SET extracted_yaml='Manually accepted'",
            "UPDATE transcripts SET exported_batch_id='batch'",
            "INSERT INTO sync_state(key,value) VALUES('transcript_parts:fixture-F','saved')",
            "UPDATE settings SET version=3",
            "UPDATE settings SET data_json='{}'",
            "UPDATE runs SET state='cancelled'",
        ):
            with self.subTest(sql=sql):
                self.db.execute("SAVEPOINT current")
                self.db.execute(sql)
                before = self.row()
                sqls = self.unit.effect_steps(self.lease, self.response, self.proof, mode="transcripts_only")
                with self.assertRaises(sqlite3.DatabaseError):
                    for stmt, args in sqls:
                        self.db.execute(stmt, args)
                self.assertEqual(before, self.row())
                self.assertFalse(self.db.execute("SELECT * FROM test_receipts").fetchall())
                self.db.execute("ROLLBACK TO current")
                self.db.execute("RELEASE current")
        for lease, mode in ((replace(self.lease, expires_at_ms=1), "transcripts_only"),
                            (replace(self.lease, expires_at_ms=self.lease.expires_at_ms+900_000), "transcripts_only"),
                            (self.lease, "full")):
            with self.subTest(lease=lease, mode=mode), self.assertRaises(sqlite3.DatabaseError):
                self.apply(lease=lease, mode=mode)

    def test_failed_receipt_rolls_back_real_effect(self):
        self.db.execute("INSERT INTO test_receipts VALUES('fake-attempt','different unit')")
        before = self.row()
        with self.assertRaises(sqlite3.IntegrityError):
            self.apply()
        self.assertEqual(self.row(), before)
        self.assertIsNotNone(self.prepare())

    def test_requires_exact_verified_render_and_no_extra_source(self):
        u = self.unit
        old = freeze_work(SourceRef(SPACE, "transcript", T["file_id"], T["modified_time"]),
                          "transcript.extract:v1", T["raw_markdown"])
        self.assertNotEqual(old.plan_id, u.work.primary.plan_id)
        self.assertNotEqual(old.units[0].unit_id, u.work.primary.unit_id)
        for p in (None, replace(self.proof, recipe="transcript.extract:v1"), replace(self.proof, message_sha256="0"*64),
                  replace(self.proof, settings_version=3), replace(self.proof, reply_sha256="0"*64),
                  replace(self.proof, receipt=replace(self.receipt, attempt_id="other"))):
            with self.subTest(proof=p):
                self.assertEqual(u.validate_accepted(self.response,p), ({}, ["transcript result is not verified"]))
                with self.assertRaisesRegex(ValueError, "^transcript result is not verified$"):
                    u.effect_steps(self.lease, self.response, p, mode="transcripts_only")
        for response in (replace(self.response, evidence=()), replace(self.response, evidence=(("c1", u.work.primary),)),
                         replace(self.response, receipt=replace(self.receipt, run=Run("other", "fixture-run"))),
                         replace(self.response, reply=RAW.replace("Bring samples","Other valid text"))):
            self.assertTrue(u.validate_accepted(response,self.proof)[1])

    def test_title_and_profile_change_bind_render_not_logical_work(self):
        for update in ("UPDATE transcripts SET title='Sync 2026/12/02'",
                       """UPDATE settings SET data_json=json_set(data_json,'$.user.name','Other')"""):
            with self.subTest(update=update):
                self.db.execute("SAVEPOINT different_render")
                self.db.execute(update)
                fresh = self.prepare()
                self.assertEqual(fresh.work, self.unit.work)
                self.assertNotEqual(fresh.message_sha256, self.unit.message_sha256)
                self.assertTrue(fresh.validate_accepted(self.response,self.proof)[1])
                self.db.execute("ROLLBACK TO different_render")
                self.db.execute("RELEASE different_render")

    def test_reject_invalid_bounded_yaml_without_detail_or_effect(self):
        for raw in (RAW.replace("fixture-F", "other"), RAW.replace("open_questions: []", ""),
                    RAW.replace("summary: Noa will bring amber samples.", "summary: []"),
                    RAW.replace("meeting_date: 2026-12-09", "meeting_date: not-a-date"),
                    RAW.replace("open_questions: []","another: value\nopen_questions: []"),
                    RAW.replace("decisions: [Use amber.]","decisions: &list [Use amber.]"),
                    "\n"*33000):
            p=replace(self.proof,reply_sha256=self.digest(raw))
            response=replace(self.response,reply=raw)
            self.assertEqual(self.unit.validate_accepted(response,p),({},["transcript result is not verified"]))
            with self.assertRaisesRegex(ValueError, "^transcript result is not verified$"):
                self.unit.effect_steps(self.lease,response,p,mode="transcripts_only")
        self.assertIsNone(self.row()["extracted_yaml"])

    def test_hosted_rejects_duplicate_fields_without_changing_legacy_acceptance(self):
        for raw in (
            RAW.replace("file_id: fixture-F", "file_id: wrong-file\nfile_id: fixture-F"),
            RAW.replace("decisions: [Use amber.]", "decisions: [Use amber.]\ndecisions: []"),
            RAW.replace("    due: null", "    due: 2026-12-10\n    'due': null"),
        ):
            with self.subTest(raw=raw):
                proof = replace(self.proof, reply_sha256=self.digest(raw))
                response = replace(self.response, reply=raw)
                self.assertEqual(transcripts.parse_extraction(raw, "fixture-F")[0], "fixture-F")
                self.assertEqual(self.unit.validate_accepted(response, proof),
                                 ({}, ["transcript result is not verified"]))
                with self.assertRaisesRegex(ValueError, "^transcript result is not verified$"):
                    self.apply(response=response, proof=proof)
                self.assertEqual(self.row()["status"], "pending_extraction")
                self.assertIsNone(self.row()["extracted_yaml"])
                self.assertFalse(self.db.execute("SELECT * FROM test_receipts").fetchall())

    def test_hosted_quotes_are_verbatim_in_the_matching_turn_when_present(self):
        for raw in (
            RAW.replace("    quote: \"Noa: I'll bring samples.\"\n", ""),
            RAW.replace("I'll bring samples.", "I confirmed a secret launch."),
            RAW.replace("Noa: I'll bring samples.", "Ana: I'll bring samples."),
            RAW.replace("Noa: I'll bring samples.", "Noa: sample"),
            RAW.replace("waiting_on_others: []", "waiting_on_others: [{item: Confirmed, quote: 'Noa: Not in source'}]"),
        ):
            with self.subTest(raw=raw):
                proof = replace(self.proof, reply_sha256=self.digest(raw))
                response = replace(self.response, reply=raw)
                self.assertTrue(self.unit.validate_accepted(response, proof)[1])
                with self.assertRaisesRegex(ValueError, "^transcript result is not verified$"):
                    self.apply(response=response, proof=proof)
                self.assertEqual(self.row()["status"], "pending_extraction")
                self.assertFalse(self.db.execute("SELECT * FROM test_receipts").fetchall())

    def test_tabbed_sources_never_take_quotes_from_the_notes_tab(self):
        notes = "# TAB: Notes\n\nNoa: I'll bring samples.\n\n---\n\n"
        for spoken, expected in (("Noa: Just saying hello.", False),
                                 ("**Noa's Presentation:** I'll bring samples. ✅", True)):
            with self.subTest(spoken=spoken):
                self.db.execute("UPDATE transcripts SET raw_markdown=?", (notes + "# TAB: Transcript\n\n" + spoken,))
                unit = self.prepare()
                receipt = replace(self.receipt, work=unit.work)
                proof = replace(self.proof, receipt=receipt, message_sha256=unit.message_sha256)
                response = Accepted(receipt, (("s1", unit.work.primary),), RAW)
                self.assertEqual(not unit.validate_accepted(response, proof)[1], expected)

    def test_oversize_ambiguous_and_legacy_work_not_prepared(self):
        self.assertIsNone(prepare_transcript(lambda *_: [{},{}],SPACE,T["file_id"]))
        for sql, args in (
            ("UPDATE transcripts SET raw_markdown=?", ("x"*(PART_BYTES+1),)),
            ("UPDATE transcripts SET raw_markdown=''", ()),
            ("UPDATE transcripts SET raw_markdown=?", (" \n\t ",)),
            ("UPDATE settings SET data_json='null'", ()),
            ("INSERT INTO sync_state(key,value) VALUES('transcript_parts:fixture-F','')", ()),
        ):
            self.db.execute("SAVEPOINT previous")
            self.db.execute(sql,args)
            self.assertIsNone(self.prepare())
            self.db.execute("ROLLBACK TO previous")
            self.db.execute("RELEASE previous")
