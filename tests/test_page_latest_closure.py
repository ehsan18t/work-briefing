from __future__ import annotations

import io
import json
import os
import sys
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_briefing import Base, day

import app
from core import page


class LatestClosure(Base):
    def prepare(self):
        output = io.StringIO()
        with redirect_stdout(output):
            app.prepare(SimpleNamespace(no_sync=True), self.config, self.db)
        return output.getvalue()

    def feedback_audit(self):
        with self.db.connect() as conn:
            return [json.loads(row[0]) for row in conn.execute(
                "SELECT summary_json FROM patch_logs WHERE batch_id = 'feedback'"
            )]

    def check_order(self, latest_saved_last):
        self.config["storage"]["transcripts_dir"] = str(self.root / "transcripts")
        a, b, c, d = [self.add_task(title=title)["id"] for title in ("First", "Second", "Keep", "Other")]
        latest = page.render(self.db, self.config)
        dated, = (path for path in latest.parent.glob("*.md") if path != latest)
        older, newer = (dated, latest) if latest_saved_last else (latest, dated)

        # Each file ticks one task and removes the other. Both also edit a third.
        for index, (path, tick, drop, title) in enumerate(
            [(older, a, b, "Earlier"), (newer, b, a, "Later")]
        ):
            lines = []
            for line in path.read_text(encoding="utf-8").splitlines():
                if line.endswith(drop):
                    continue
                if line.endswith(tick) or (path == older and line.endswith(d)):
                    line = line.replace("[ ]", "[x]")
                if line.endswith(c):
                    line = line.replace("**Keep**", f"**{title}** · due {day(index + 1)}")
                lines.append(line)
            path.write_text("\n".join(lines) + "\n", encoding="utf-8")
            saved = 1_700_000_000 + index * 10
            os.utime(path, (saved, saved))

        output = self.prepare()
        self.assertEqual(self.db.get_task_status_map(), {a: "cancelled", b: "completed", c: "open", d: "completed"})
        kept = self.db.get_tasks("id = ?", (c,))[0]
        self.assertEqual((kept["title"], kept["due_date"]), ("Later", day(2)))
        self.assertIn(f"{a} drop:", output)
        self.assertIn(f"{b} done:", output)
        self.assertNotIn(f"{a} done:", output)
        self.assertNotIn(f"{b} drop:", output)
        self.assertEqual(self.feedback_audit(), [{"changes": 7}])

        before = self.db.get_tasks()
        self.assertEqual(self.prepare(), "")
        self.assertEqual(self.db.get_tasks(), before)
        self.assertEqual(self.feedback_audit(), [{"changes": 7}])

    def test_latest_file_saved_last(self):
        self.check_order(latest_saved_last=True)

    def test_dated_file_saved_last(self):
        self.check_order(latest_saved_last=False)
