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


class TerminalEdits(Base):
    def prepare(self):
        with redirect_stdout(io.StringIO()) as output:
            app.prepare(SimpleNamespace(no_sync=True), self.config, self.db)
        return output.getvalue()

    def feedback_audit(self):
        with self.db.connect() as conn:
            return [json.loads(row[0]) for row in conn.execute(
                "SELECT summary_json FROM patch_logs WHERE batch_id = 'feedback'"
            )]

    def check_saved_order(self, latest_last):
        self.config["storage"]["transcripts_dir"] = str(self.root / "transcripts")
        tick, drop, later, other = [self.add_task(title=t)["id"] for t in ("Tick", "Drop", "Later", "Other")]
        latest = page.render(self.db, self.config)
        dated, = (path for path in latest.parent.glob("*.md") if path != latest)
        paths = (dated, latest) if latest_last else (latest, dated)
        for index, path in enumerate(paths):
            lines = []
            for line in path.read_text(encoding="utf-8").splitlines():
                if index == 0:
                    if line.endswith(tick):
                        line = line.replace("[ ]", "[x]")
                    elif line.endswith(drop):
                        continue
                    elif line.endswith(later):
                        line = line.replace("**Later**", f"**Earlier edit** · due {day(2)}")
                else:
                    if line.endswith((tick, drop)):
                        for title in ("Tick", "Drop"):
                            line = line.replace(f"**{title}**", f"**Ignored {title}** · due {day(3)}")
                    elif line.endswith(later):
                        line = line.replace("[ ]", "[x]")
                    elif line.endswith(other):
                        line = line.replace("**Other**", f"**Still editable** · due {day(4)}")
                lines.append(line)
            path.write_text("\n".join(lines) + "\n", encoding="utf-8")
            saved = 1_700_000_000 + index
            os.utime(path, (saved, saved))

        output = self.prepare()
        tasks = {t["id"]: t for t in self.db.get_tasks()}
        for key, title, status in ((tick, "Tick", "completed"), (drop, "Drop", "cancelled")):
            row = tasks[key]
            self.assertEqual((row["status"], row["title"], row["due_date"]), (status, title, None))
            self.assertFalse(row["user_title"])
            self.assertNotIn("my_due", row["facts"])
            self.assertNotIn(f"{key} title", output)
            self.assertNotIn(f"{key} due", output)
        self.assertEqual(tasks[later]["status"], "completed")
        self.assertEqual((tasks[later]["title"], tasks[later]["due_date"]), ("Earlier edit", day(2)))
        self.assertEqual((tasks[other]["title"], tasks[other]["due_date"]), ("Still editable", day(4)))
        self.assertIn(f"{tick} done:", output)
        self.assertIn(f"{drop} drop:", output)
        self.assertEqual(self.feedback_audit(), [{"changes": 7}])
        self.assertEqual(self.prepare(), "")
        self.assertEqual({t["id"]: t for t in self.db.get_tasks()}, tasks)
        self.assertEqual(self.feedback_audit(), [{"changes": 7}])

    def test_latest_saved_last(self):
        self.check_saved_order(True)

    def test_dated_saved_last(self):
        self.check_saved_order(False)
