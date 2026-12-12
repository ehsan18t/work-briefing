"""A terminal refresh write belongs to one claim generation, including its private log."""
import tempfile
import unittest
from pathlib import Path

from jobs import refresh
from jobs.hrana import DatabaseError
from test_hosted import workspace


class RefreshLogGeneration(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.db = workspace(Path(directory))
        self.addCleanup(self.db.conn.close)
        self.sql = self.db.execute
        self.sql("INSERT INTO runs(id, trigger, state, created_at) VALUES ('r', 'web', 'queued', '2026')")
        self.assertEqual(refresh.claim(self.db, "r", False), ("r", 1))

    def row(self):
        return self.sql("SELECT * FROM runs WHERE id = 'r'")[0]

    def takeover(self):
        self.sql("UPDATE runs SET heartbeat_at = '2000' WHERE id = 'r'")
        self.assertEqual(refresh.claim(self.db, "r", False), ("r", 2))
        self.sql("UPDATE runs SET log = 'new heartbeat' WHERE id = 'r'")

    def finish(self, gen=1, state="succeeded", log="diagnostic", problem=""):
        refresh.finish(self.db, "r", gen, state, problem, {"sync": "ok"}, {"items": 2}, log)

    def interrupt(self, state, problem):
        self.sql("UPDATE runs SET state = ?, problem = ?, finished_at = 'then', claim_gen = claim_gen + 1 "
                 "WHERE id = 'r'", (state, problem))

    def test_predecessor_cannot_overwrite_a_running_or_finished_successor(self):
        self.takeover()
        running = self.row()
        self.finish()
        self.assertEqual(self.row(), running)
        self.finish(2, log="successor")
        finished = self.row()
        self.assertEqual(finished["log"], "successor")
        self.finish()
        self.assertEqual(self.row(), finished)

    def test_successor_failure_is_not_expiry_even_with_the_same_problem(self):
        self.takeover()
        self.finish(2, "failed", "new failure", "The job stopped responding.")
        finished = self.row()
        self.finish()
        self.assertEqual(self.row(), finished)

    def test_cancelled_generation_keeps_diagnostic_but_not_late_status(self):
        self.interrupt("cancelled", "Cancelled on the website.")
        before = self.row()
        self.finish()
        self.assertEqual(self.row(), {**before, "log": "diagnostic"})

    def test_late_predecessor_cannot_replace_newer_cancelled_diagnostics(self):
        self.takeover()
        self.interrupt("cancelled", "Cancelled on the website.")
        self.finish(2, log="successor cancelled")
        self.finish()
        self.assertEqual(self.row()["log"], "successor cancelled")

    def test_expired_generation_can_save_diagnostics_without_revival(self):
        self.interrupt("failed", "The job stopped responding.")
        before = self.row()
        self.finish()
        self.assertEqual(self.row(), {**before, "log": "diagnostic"})

    def test_unconfirmed_failure_keeps_the_existing_log(self):
        self.sql("UPDATE runs SET log = 'original'")
        self.interrupt("failed", "Other failure")
        before = self.row()
        self.finish()
        self.assertEqual(self.row(), before)

    def overflow(self):
        for i in range(refresh.LOG_KEEP_RUNS + 1):
            self.sql("INSERT INTO runs(id, trigger, state, created_at, log) VALUES (?, 'web', 'succeeded', ?, 'old')",
                     (str(i), f"2025-01-{i + 1:02}"))
        self.sql("INSERT INTO runs(id, trigger, state, created_at, log) VALUES ('active','web','running','2024','live')")

    def test_only_a_winning_finish_can_prune_and_never_an_active_log(self):
        self.takeover()
        self.overflow()
        before = self.sql("SELECT id, log FROM runs ORDER BY id")
        self.finish()
        self.assertEqual(self.sql("SELECT id, log FROM runs ORDER BY id"), before)
        self.finish(2, log="winner")
        self.assertEqual(self.sql("SELECT log FROM runs WHERE id = 'active'")[0]["log"], "live")
        self.assertEqual(self.sql("SELECT count(*) AS n FROM runs WHERE state = 'succeeded' AND log <> ''")[0]["n"],
                         refresh.LOG_KEEP_RUNS)

    def test_direct_interruptions_keep_only_the_twenty_newest_diagnostics(self):
        for state, problem in (("cancelled", "Cancelled on the website."), ("failed", "The job stopped responding.")):
            with self.subTest(state=state):
                self.sql("DELETE FROM runs WHERE id <> 'r'")
                for i in range(refresh.LOG_KEEP_RUNS + 3):
                    run = f"run-{i:02}"
                    self.sql("INSERT INTO runs(id, trigger, state, created_at, claim_gen, stage, problem) "
                             "VALUES (?, 'web', ?, ?, 2, 'sync', ?)", (run, state, f"2027-01-{i + 1:02}", problem))
                    refresh.finish(self.db, run, 1, "succeeded", "", {}, {}, log=run)
                kept = self.sql("SELECT log FROM runs WHERE log <> '' ORDER BY id")
                self.assertEqual(kept, [{"log": f"run-{i:02}"} for i in range(3, refresh.LOG_KEEP_RUNS + 3)])

    def test_predecessor_after_failed_successor_cannot_prune(self):
        self.takeover()
        self.finish(2, "failed", "successor", "The job stopped responding.")
        self.overflow()
        before = self.sql("SELECT id, log FROM runs ORDER BY id")
        self.finish()
        self.assertEqual(self.sql("SELECT id, log FROM runs ORDER BY id"), before)

    def test_replay_does_not_rewrite_or_prune_again(self):
        self.finish()
        self.overflow()
        before = self.sql("SELECT id, log FROM runs ORDER BY id")
        self.finish(log="replay")
        self.assertEqual(self.sql("SELECT id, log FROM runs ORDER BY id"), before)

    def test_ancient_cancelled_log_is_not_resurrected(self):
        self.interrupt("cancelled", "Cancelled on the website.")
        self.sql("UPDATE runs SET created_at = '2020'")
        self.overflow()
        self.finish()
        self.assertEqual(self.row()["log"], "")
        self.assertEqual(self.sql("SELECT log FROM runs WHERE id = 'active'")[0]["log"], "live")

    def test_finish_and_log_are_atomic(self):
        self.sql("CREATE TRIGGER no_log BEFORE UPDATE OF log ON runs BEGIN SELECT RAISE(ABORT, 'log'); END")
        before = self.row()
        with self.assertRaises(DatabaseError):
            self.finish()
        self.assertEqual(self.row(), before)

    def test_workspace_without_log_column(self):
        self.sql("ALTER TABLE runs DROP COLUMN log")
        self.finish(log=None)
        self.assertEqual(self.row()["state"], "succeeded")
