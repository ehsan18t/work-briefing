"""Offline acceptance: G + a fake held attempt + a real, independently opened SQLite workspace."""
import json
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from pathlib import Path

from core.ai_work_units import SourceRef, freeze_work
from jobs.ai_client import Accepted, Completed, Lease, Part, Receipt, Report, Run, Work, run_hosted_ai
from jobs.ai_receipts import SyntheticTranscriptCheckpoints, install_synthetic_schema, validate_synthetic
from jobs.migrate import ROOT, statements


RUN = Run("fixture-space", "run-1")
TEXT = "Meet 💬 tomorrow"
FINDING = {"kind": "decision", "alias": "s1", "start_byte": 5, "end_byte": 9}
PATCH = {"findings": [FINDING]}


def unit(text=TEXT, source_id="t", revision="r1", workspace=RUN.workspace_id):
    ref = SourceRef(workspace, "transcript", source_id, revision)
    m = freeze_work(ref, "transcript.extract:v1", text)
    u = m.units[0]
    return Work("transcript_extraction", Part("transcript", source_id, revision, m.plan_id, u.unit_id,
                                              u.ordinal, u.start_byte, u.end_byte))


class Worker:
    def __init__(self, db, work):
        self.db, self.work = db, work
        self.lease = Lease(RUN, 2, 20_000)
        self.held = None
        self.sends = 0
        self.reply = json.dumps(PATCH)

    def claim(self, run):
        return self.lease

    def execute(self, lease, request):
        # Stable, independently held exact attempt, NOT a workspace assertion authorizing a new send.
        if self.held is not None:
            if self.db.read(lease.run.workspace_id, self.work) == self.held:
                return Completed(self.held)
            return "held"
        self.sends += 1
        self.held = Receipt(lease.run, lease.claim_generation, "attempt-1", self.work)
        return Accepted(self.held, (("s1", self.work.primary),), self.reply)

    def reconcile(self, lease, receipt):
        durable = self.db.read(lease.run.workspace_id, self.work)
        return Completed(durable) if durable is not None and durable == self.held == receipt else "held"


class WorkspaceReceipts(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "fixture.db"
        self.now = 1000
        with closing(self.connect()) as db:
            for name in ("0001_engine.sql", "0002_hosted.sql", "0015_ai_run_modes.sql"):
                for stmt in statements((ROOT / "workspace" / name).read_text()):
                    db.execute(stmt)
            db.execute("INSERT INTO runs (id,trigger,state,created_at,claim_gen,ai_mode) "
                       "VALUES (?,'manual','running','2020',2,'full')", (RUN.app_run_id,))
            db.execute("INSERT INTO transcripts (file_id,title,modified_time,raw_markdown,updated_at) "
                       "VALUES ('t','personal title','r1',?,'2020')", (TEXT,))
            db.execute("INSERT INTO tasks (id,title,notes,user_title,created_at,updated_at) "
                       "VALUES ('user-id','my title','private note',1,'2020','2020')")
            db.execute("INSERT INTO notes (id,type,title,first_seen) VALUES ('user-note','note','my own note','2020')")
            db.commit()
            install_synthetic_schema(db, RUN.workspace_id)
        self.work = unit()
        self.store = SyntheticTranscriptCheckpoints(RUN.workspace_id, self.connect, lambda: self.now, mode="full")
        self.worker = Worker(self.store, self.work)

    def connect(self):
        return sqlite3.connect(self.path)

    def sql(self, stmt, args=()):
        with closing(self.connect()) as db:
            rows = db.execute(stmt, args).fetchall()
            db.commit()
            return rows

    def run_one(self, validator=validate_synthetic):
        return run_hosted_ai(RUN, "full", (self.work,), worker=self.worker, checkpoints=self.store,
                             validators={self.work.stage: validator}, now_ms=lambda: self.now)

    def count(self):
        return self.sql("SELECT COUNT(*) FROM synthetic_ai_unit_results")[0][0]

    def commit_unit(self, work, attempt="attempt-1", patch=PATCH, lease=None):
        lease = lease or self.worker.lease
        r = Receipt(lease.run, lease.claim_generation, attempt, work)

        def edit(tx):
            old = tx.receipt(work)
            if old == r:
                return
            if old is not None or not tx.guarded(lease, work, (("s1", work.primary),)):
                raise ValueError("conflict")
            tx.apply(work, patch)
            tx.record(r)
        self.store.atomic(RUN.workspace_id, edit)

    def test_normal_apply_preserves_legacy_state_and_duplicate_across_resumes(self):
        tables = ("transcripts", "tasks", "notes", "runs", "sync_state", "meta")
        before = [self.sql("SELECT * FROM " + t) for t in tables]
        self.assertEqual(self.run_one(), Report(1, "complete"))
        self.assertEqual(self.run_one(), Report(1, "complete"))
        self.assertEqual([self.sql("SELECT * FROM " + t) for t in tables], before)
        self.assertEqual(self.worker.sends, 1)
        self.assertEqual(self.count(), 1)
        row = self.sql("SELECT findings_json FROM synthetic_ai_unit_results")[0][0]
        self.assertEqual(json.loads(row), PATCH["findings"])
        self.assertNotIn(TEXT, row)
        # Reading an exact historical ack remains valid after claim / source move; no reapplication.
        self.sql("UPDATE runs SET claim_gen=3, state='canceled'")
        self.sql("UPDATE transcripts SET modified_time='r2'")
        self.commit_unit(self.work)
        self.assertEqual(self.store.read(RUN.workspace_id, self.work), self.worker.held)
        self.assertEqual(self.count(), 1)

    def test_wrong_run_generation_mode_state_content_and_revision_at_commit(self):
        for mutate, undo in (
            ("UPDATE runs SET id='elsewhere'", "UPDATE runs SET id='run-1'"),
            ("UPDATE runs SET claim_gen=3", "UPDATE runs SET claim_gen=2"),
            ("UPDATE runs SET state='canceled'", "UPDATE runs SET state='running'"),
            ("UPDATE runs SET ai_mode='transcripts_only'", "UPDATE runs SET ai_mode='full'"),
            ("UPDATE runs SET ai_mode='sources_only'", "UPDATE runs SET ai_mode='full'"),
            ("UPDATE runs SET ai_mode='legacy'", "UPDATE runs SET ai_mode='full'"),
            ("UPDATE transcripts SET modified_time='r2'", "UPDATE transcripts SET modified_time='r1'"),
            ("UPDATE transcripts SET raw_markdown='changed'", "UPDATE transcripts SET raw_markdown=?"),
            ("UPDATE transcripts SET status='extracted'", "UPDATE transcripts SET status='pending_extraction'"),
            ("UPDATE transcripts SET exported_batch_id='batch'", "UPDATE transcripts SET exported_batch_id=NULL"),
            ("UPDATE transcripts SET extracted_yaml='edited'", "UPDATE transcripts SET extracted_yaml=NULL"),
        ):
            with self.subTest(mutate=mutate):
                self.worker = Worker(self.store, self.work)
                def raced(w, evidence, reply):
                    self.sql(mutate)
                    return validate_synthetic(w, evidence, reply)
                self.assertEqual(self.run_one(raced), Report(0, "held"))
                self.sql(undo, (TEXT,) if "?" in undo else ())
                self.assertEqual(self.run_one(), Report(0, "held"))
                self.assertEqual((self.count(), self.worker.sends), (0, 1))

    def test_wrong_workspace_part_and_context_never_return_others_receipt(self):
        self.assertEqual(self.run_one(), Report(1, "complete"))
        self.assertIsNone(self.store.read("other", self.work))
        with self.assertRaises(ValueError):
            self.store.atomic("other", lambda tx: self.fail("wrong namespace"))
        mislabeled = SyntheticTranscriptCheckpoints("other", self.connect, lambda: self.now, mode="full")
        with self.assertRaises(ValueError):
            mislabeled.read("other", self.work)
        with self.assertRaises(ValueError):
            mislabeled.atomic("other", lambda tx: self.fail("wrong DB binding"))
        p, w = self.work.primary, self.work
        for other in (replace(w, primary=replace(p, source_id="elsewhere")),
                      replace(w, primary=replace(p, source_revision="other")),
                      replace(w, primary=replace(p, plan_id="0"*64)), replace(w, primary=replace(p, end_byte=4)),
                      replace(w, stage="task_note_extraction"), replace(w, context=(unit(source_id="other").primary,)),
                      unit(workspace="elsewhere")):
            self.assertIsNone(self.store.read(RUN.workspace_id, other))
            with self.assertRaises(ValueError):
                self.commit_unit(other)
        self.assertEqual(self.count(), 1)

    def test_attempt_and_work_uniqueness(self):
        self.commit_unit(self.work)
        with self.assertRaises(ValueError):
            self.commit_unit(self.work, "attempt-2")
        self.sql("UPDATE transcripts SET modified_time='r2'")
        newer = unit(revision="r2")
        with self.assertRaises(sqlite3.IntegrityError):
            self.commit_unit(newer)
        self.assertIsNone(self.store.read(RUN.workspace_id, newer))
        self.commit_unit(newer, attempt="attempt-2")
        self.assertEqual(self.count(), 2)

    def test_evidence_checks_exact_shape_without_bool_integer_coercion(self):
        p = self.work.primary
        for evidence in ((("s1", replace(p, ordinal=False)),), (("s2", p),), [["s1", p]], ()):
            self.assertTrue(validate_synthetic(self.work, evidence, json.dumps(PATCH))[1])
            def check(tx):
                self.assertFalse(tx.guarded(self.worker.lease, self.work, evidence))
            self.store.atomic(RUN.workspace_id, check)
        self.assertEqual(self.count(), 0)

    def test_only_one_whole_primary_part(self):
        text = "abc" * 4000
        self.sql("UPDATE transcripts SET raw_markdown=?", (text,))
        with self.assertRaises(ValueError):
            self.commit_unit(unit(text=text))
        self.assertEqual(self.count(), 0)

    def test_concurrent_identical_and_conflicting_callbacks(self):
        def write(attempt):
            try:
                self.commit_unit(self.work, attempt)
                return True
            except ValueError:
                return False
        with ThreadPoolExecutor(max_workers=4) as pool:
            self.assertEqual(list(pool.map(write, ["same"] * 6)), [True] * 6)
            self.assertEqual(list(pool.map(write, ["other"] * 3)), [False] * 3)
        self.assertEqual(self.count(), 1)

    def test_reject_unknown_fields_alias_bad_utf8_ranges_and_partial_or_duplicate_results(self):
        for value in ({"raw": TEXT}, {"findings": [{**FINDING, "text": TEXT}]},
                      {"findings": [{**FINDING, "kind": "raw_private_content"}]},
                      {"findings": [{**FINDING, "alias": "c1"}]},
                      {"findings": [{**FINDING, "start_byte": True}]},
                      {"findings": [{**FINDING, "end_byte": 7}]},  # cuts a UTF-8 scalar
                      {"findings": [FINDING, FINDING]}, {"findings": [FINDING, {"bad": 1}]}):
            with self.subTest(value=value):
                self.worker = Worker(self.store, self.work)
                self.worker.reply = json.dumps(value)
                self.assertEqual(self.run_one(), Report(0, "held"))
                self.assertEqual(self.count(), 0)
                # Even a buggy validator that claims success cannot store these shapes.
                with self.assertRaises(ValueError):
                    self.commit_unit(self.work, patch=value)
        self.worker = Worker(self.store, self.work)
        self.worker.reply = '{"findings":[],"findings":[]}'
        self.assertEqual(self.run_one(), Report(0, "held"))
        self.assertEqual(self.count(), 0)

    def test_incomplete_callback_or_lease_expiry_rolls_back(self):
        def write(tx):
            lease = self.worker.lease
            self.assertTrue(tx.guarded(lease, self.work, (("s1", self.work.primary),)))
            tx.apply(self.work, PATCH)
        with self.assertRaises(ValueError):
            self.store.atomic(RUN.workspace_id, write)
        def late(tx):
            write(tx)
            lease = self.worker.lease
            tx.record(Receipt(RUN, lease.claim_generation, "attempt-1", self.work))
            self.now = lease.expires_at_ms
        with self.assertRaises(ValueError):
            self.store.atomic(RUN.workspace_id, late)
        self.assertEqual(self.count(), 0)

    def test_ambiguous_commit_readback_with_fresh_connection_no_resend(self):
        path = self.path
        class LostAck(sqlite3.Connection):
            def execute(self, sql, *args):
                cursor = super().execute(sql, *args)
                if sql == "COMMIT":
                    raise TimeoutError("lost synthetic acknowledgement")
                return cursor
        self.store = SyntheticTranscriptCheckpoints(RUN.workspace_id,
            lambda: sqlite3.connect(path, factory=LostAck), lambda: self.now, mode="full")
        self.worker = Worker(self.store, self.work)
        self.assertEqual(self.run_one(), Report(1, "complete"))
        self.assertEqual(self.run_one(), Report(1, "complete"))
        self.assertEqual((self.count(), self.worker.sends), (1, 1))

    def test_missing_commit_and_workspace_forgery_do_not_release_held_attempt(self):
        class BeforeCommit(sqlite3.Connection):
            def execute(self, sql, *args):
                if sql == "COMMIT":
                    raise TimeoutError("interrupted before commit")
                return super().execute(sql, *args)
        self.store = SyntheticTranscriptCheckpoints(RUN.workspace_id,
            lambda: sqlite3.connect(self.path, factory=BeforeCommit), lambda: self.now, mode="full")
        self.worker = Worker(self.store, self.work)
        self.assertEqual(self.run_one(), Report(0, "held"))
        self.assertEqual(self.count(), 0)
        self.store = SyntheticTranscriptCheckpoints(RUN.workspace_id, self.connect, lambda: self.now, mode="full")
        self.worker.db = self.store
        self.commit_unit(self.work, "different-attempt")
        self.assertEqual(self.run_one(), Report(0, "held"))
        self.assertEqual((self.count(), self.worker.sends), (1, 1))
