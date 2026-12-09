"""Writes worker/test/ranking.fixture.json: Python's ranking of fixed cases, for the Worker port.

Run from the repository root: python scripts/ranking_fixture.py
"""
from __future__ import annotations

import itertools
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core import localtime  # noqa: E402
from core.ranking import DEFAULTS, rank  # noqa: E402

TZ = "Asia/Tokyo"
NOW = datetime(2026, 12, 9, 6, 0, tzinfo=timezone.utc)
TODAY = "2026-12-09"


def base(i: int, **over):
    t = {
        "id": f"T-{i:03d}", "title": f"Task {i}", "kind": "task", "origin": "email", "impact": "none", "priority": "",
        "due_date": None, "planned_date": None, "waiting_on_me": "", "source_id": None,
        "first_seen": "2026-12-01T00:00:00+00:00", "last_activity": "2026-12-08T00:00:00+00:00",
        "created_at": "2026-12-01T00:00:00+00:00", "facts": {},
    }
    t.update(over)
    return t


def cases():
    dues = [None, "2026-12-09", "2026-12-10", "2026-12-12", "2026-12-20", "2026-12-05", "2026-11-01",
            "2026-12-09T20:00:00Z", "2026-12-10T01:00:00+09:00", "2026-12-09T23:30:00"]
    variants = [
        {}, {"waiting_on_me": "Priya"}, {"impact": "production"}, {"impact": "release"}, {"impact": "blocks"},
        {"kind": "rsvp"}, {"kind": "rsvp", "facts": {"series": True}}, {"kind": "review", "source_id": "review:a/b#1", "waiting_on_me": "Marco"},
        {"kind": "review", "source_id": "review:a/b#2", "waiting_on_me": "Marco", "priority": "high", "facts": {"re_review": True}},
        {"priority": "urgent"}, {"priority": "high"}, {"priority": "low", "waiting_on_me": "Priya"},
        {"facts": {"handed_off": True}}, {"facts": {"doubt": "maybe done already"}}, {"facts": {"flags": ["CI failing"]}},
        {"facts": {"priority": "Highest"}}, {"facts": {"category": "In Progress"}}, {"kind": "qa"}, {"origin": "meeting"},
        {"last_activity": "2026-10-01T00:00:00+00:00"}, {"source_id": "jira:NW-1", "last_activity": "2026-10-01T00:00:00+00:00"},
    ]
    n = 0
    for due, var in itertools.product(dues, variants):
        n += 1
        yield base(n, due_date=due, **var)


def main() -> None:
    localtime.set_timezone(TZ)
    out = []
    for t in cases():
        r = rank(t, dict(DEFAULTS), TODAY, NOW)
        out.append({"task": t, "tier": r.tier, "reason": r.reason, "overdue": r.overdue})
    data = {"tz": TZ, "now": NOW.isoformat(), "today": TODAY, "settings": DEFAULTS, "cases": out}
    path = Path(__file__).resolve().parent.parent / "worker" / "test" / "ranking.fixture.json"
    path.write_text(json.dumps(data, indent=1) + "\n", encoding="utf-8")
    print(f"{len(out)} cases written to {path}")


if __name__ == "__main__":
    main()
