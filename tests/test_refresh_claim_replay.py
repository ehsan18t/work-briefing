"""Simulate lost refresh claim acknowledgements against a local SQLite workspace."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from jobs import refresh
from jobs.hrana import DatabaseError
from test_hosted import FakeHrana, workspace


class ClaimReplay(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.db = workspace(Path(folder))
        self.competitor = FakeHrana(Path(folder) / "remote.db")
        self.addCleanup(self.competitor.conn.close)
        self.addCleanup(self.db.conn.close)
        self.sql = self.db.execute
        self.send = self.db.transaction

    def queue(self, run="r"):
        self.sql("INSERT INTO runs(id, trigger, state, created_at) VALUES (?, 'web', 'queued', 'now')", (run,))

    def resend(self, run, between=lambda: None):
        # Hrana resends the exact request body, not a second Python claim() call.
        def twice(stmts, *args):
            self.send(stmts, *args)
            between()
            return self.send(stmts, *args)

        def execute(sql, args=()):
            if sql.startswith(("UPDATE runs", "INSERT INTO runs")):
                self.sql(sql, args)
                between()
            return self.sql(sql, args)

        with patch.object(self.db, "transaction", twice), patch.object(self.db, "execute", execute):
            return refresh.claim(self.db, run, False)

    def test_replay_recovers_only_this_attempt(self):
        self.queue()
        self.assertEqual(self.resend("r"), ("r", 1))
        self.assertIsNone(refresh.claim(self.db, "r", False))
        self.assertEqual(self.sql("SELECT state, claim_gen FROM runs"), [{"state": "running", "claim_gen": 1}])

    def test_same_generation_competitor_cannot_take_the_winners_receipt(self):
        self.queue()

        def interleave(stmts):
            self.assertEqual(refresh.claim(self.competitor, "r", False), ("r", 1))
            return self.send(stmts)

        with patch.object(self.db, "transaction", interleave):
            self.assertIsNone(refresh.claim(self.db, "r", False))
        self.assertEqual(self.sql("SELECT claim_gen FROM runs"), [{"claim_gen": 1}])

    def test_manual_creation_rechecks_for_new_active_run(self):
        def interleave(stmts):
            self.queue()
            return self.send(stmts)

        with patch.object(self.db, "transaction", interleave):
            self.assertIsNone(refresh.claim(self.db, "", False))
        self.assertEqual(self.sql("SELECT id, state FROM runs"), [{"id": "r", "state": "queued"}])

    def test_manual_creation_replay_does_not_duplicate_run(self):
        run, gen = self.resend("")
        self.assertEqual(gen, 1)
        self.assertEqual(self.sql("SELECT id, state FROM runs"), [{"id": run, "state": "running"}])

    def test_replay_after_supersession_or_cancellation_is_not_ownership(self):
        for state in ("running", "cancelled"):
            with self.subTest(state=state):
                self.queue(state)

                def supersede():
                    self.sql("UPDATE runs SET state=?, claim_gen=claim_gen+1 WHERE id=?", (state, state))
                self.assertIsNone(self.resend(state, supersede))

    def test_terminal_state_alone_invalidates_receipt(self):
        self.queue()
        self.assertIsNone(self.resend("r", lambda: self.sql("UPDATE runs SET state='failed'")))

    def test_all_acknowledgements_lost_after_commit(self):
        self.queue()

        def lose(stmts, *args):
            self.send(stmts, *args)
            raise DatabaseError("no response")

        with patch.object(self.db, "transaction", lose):
            self.assertEqual(refresh.claim(self.db, "r", False), ("r", 1))

    def test_receipt_failure_rolls_back_claim(self):
        self.queue()
        self.sql("CREATE TRIGGER block_marker BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'blocked'); END")
        with self.assertRaisesRegex(DatabaseError, "blocked"):
            refresh.claim(self.db, "r", False)
        self.assertEqual(self.sql("SELECT state, claim_gen FROM runs"), [{"state": "queued", "claim_gen": 0}])

    def test_stale_takeover_survives_replay_and_prunes_old_receipts(self):
        before = self.sql("SELECT count(*) AS n FROM meta")[0]["n"]
        for run in ("first", "second"):
            self.queue(run)
            self.assertEqual(refresh.claim(self.db, run, False), (run, 1))
            self.sql("UPDATE runs SET heartbeat_at='2000' WHERE id=?", (run,))
            self.assertEqual(self.resend(run), (run, 2))
            self.sql("UPDATE runs SET state='succeeded' WHERE id=?", (run,))
        self.assertEqual(self.sql("SELECT count(*) AS n FROM meta"), [{"n": before + 1}])
