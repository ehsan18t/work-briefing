"""Only an actual reopen should discard the previous closure reason."""
from core import extract
from test_briefing import Base


class ReopenedOutcome(Base):
    def apply_entry(self, n, tid, section, **fields):
        self.chat(n, "Task update")
        batch, _ = self.batch()
        entry = {"id": tid, "evidence": ["c1"], **fields}
        return extract.apply(self.db, self.config, self.reply(batch, **{section: [entry]}))

    def check_reopen(self, outcome, status):
        task = self.add_task()
        tid = task["id"]
        self.apply_entry(1, tid, "resolved", outcome=outcome, reason="Previous decision")
        closed, = self.db.get_tasks()
        self.assertEqual((closed["status"], closed["outcome"]), (status, "Previous decision"))
        report = self.apply_entry(2, tid, "reopened")
        reopened, = self.db.get_tasks()
        self.assertEqual(report.reopened, [f"{tid} {task['title']}"])
        self.assertEqual(reopened["status"], "open")
        self.assertIsNone(reopened["completed_at"])
        self.assertEqual(reopened["closed_by"], "")
        self.assertEqual(reopened["outcome"], "")
        for field in ("title", "project", "requester", "created_at"):
            self.assertEqual(reopened[field], task[field])
        self.assertEqual(reopened["sources"], closed["sources"] + ["chat:spaces/S/messages/2"])

    def test_reopen_completed(self):
        self.check_reopen("done", "completed")

    def test_reopen_cancelled(self):
        self.check_reopen("cancelled", "cancelled")

    def test_reopening_one_leaves_the_other_closed(self):
        first = self.add_task()["id"]
        self.apply_entry(1, first, "resolved", outcome="done", reason="Sent")
        before = self.db.get_tasks("id = ?", (first,))
        self.add_task(title="Prepare slides")
        other, = self.db.get_tasks("id != ?", (first,))
        second = other["id"]
        self.apply_entry(2, second, "resolved", outcome="cancelled", reason="Not needed")
        self.apply_entry(3, second, "reopened")
        self.assertEqual(self.db.get_tasks("id = ?", (first,)), before)

    def test_rejected_reopen_preserves_closed_task(self):
        tid = self.add_task()["id"]
        self.apply_entry(1, tid, "resolved", outcome="done", reason="Sent")
        before = self.db.get_tasks()
        with self.assertRaisesRegex(extract.PatchError, "unknown aliases"):
            self.apply_entry(2, tid, "reopened", evidence=["unknown"])
        self.assertEqual(self.db.get_tasks(), before)

    def test_already_open_keeps_outcome(self):
        tid = self.add_task()["id"]
        with self.db.connect() as conn:
            conn.execute("UPDATE tasks SET outcome = 'Existing note' WHERE id = ?", (tid,))
        report = self.apply_entry(1, tid, "reopened")
        self.assertEqual(report.reopened, [])
        self.assertEqual(self.db.get_tasks()[0]["outcome"], "Existing note")
