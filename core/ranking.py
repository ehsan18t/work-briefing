from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from core import localtime

TIERS = ("now", "today", "week", "stale", "handed_off", "later")
DEFAULTS = {
    "now_max": 5,
    "today_max": 8,
    "due_soon_days": 1,
    "week_days": 7,
    "overdue_stale_days": 14,
    "quiet_days": 21,
    "rsvp_days": 2,
    "fyi_days": 3,
    "group_reviews_from": 3,
}


def settings(config: dict[str, Any]) -> dict[str, int]:
    given = config.get("ranking") or {}
    unknown = set(given) - set(DEFAULTS)
    if unknown:
        raise ValueError(f"Unknown ranking setting(s) in config.yaml: {', '.join(sorted(unknown))}")
    return {**DEFAULTS, **{k: int(v) for k, v in given.items()}}


@dataclass
class Ranked:
    task: dict[str, Any]
    tier: str
    reason: str
    overdue: int
    sort: tuple[Any, ...]


_TZ_OFFSET_RE = re.compile(r"(?:[zZ]|[+-]\d{2}:?\d{2})$")


def due_day(due: str) -> str:
    # Times without an offset come from the AI and are already local.
    if len(due) == 10 or not _TZ_OFFSET_RE.search(due):
        return due[:10]
    return localtime.local_day(due)


def days_between(a: str, b: str) -> int:
    return (datetime.fromisoformat(b) - datetime.fromisoformat(a)).days


def rank(task: dict[str, Any], cfg: dict[str, int], today: str, now: datetime | None = None) -> Ranked:
    now = now or datetime.now(timezone.utc)
    due = task["due_date"]
    left = days_between(today, due_day(due)) if due else None
    overdue = -left if left is not None and left < 0 else 0
    facts, kind, waiting = task["facts"], task["kind"], task["waiting_on_me"]
    priority = str(task.get("priority") or "").lower()
    pri_rank = {"urgent": 0, "high": 1, "medium": 2, "": 2, "low": 3}.get(priority, 2)
    re_review = 0 if (kind != "review" or facts.get("re_review")) else 1
    quiet = now - localtime.parse_iso(task["last_activity"] or task["created_at"])
    code = bool(task["source_id"])

    def out(tier: str, reason: str) -> Ranked:
        impact = ("production", "release", "blocks", "none").index(task["impact"])
        sort = (-overdue, pri_rank, due or "9999", impact, re_review, not waiting, task["first_seen"], task["id"])
        return Ranked(task, tier, reason, overdue, sort)

    if kind == "rsvp":
        if facts.get("series"):
            return out("later", "recurring, no reply yet")
        soon = left is not None and left <= cfg["rsvp_days"]
        return out("today" if soon else "week", "no reply yet")
    # In QA, its due date and whoever asked about it wait on the tester.
    if facts.get("handed_off"):
        return out("handed_off", "")
    if facts.get("doubt"):
        return out("stale", facts["doubt"])
    if overdue > cfg["overdue_stale_days"]:
        return out("stale", "overdue, no recent activity")
    if not code and left is None and quiet > timedelta(days=cfg["quiet_days"]):
        return out("stale", f"quiet for {quiet.days} days")

    if overdue:
        return out("now", f"overdue by {overdue} day{'s' if overdue > 1 else ''}")
    if task["impact"] == "production":
        return out("now", "affects production")
    if task["impact"] == "release" and (left is None or left >= 0):
        return out("now", "blocks a release")
    if left is not None and left <= cfg["due_soon_days"]:
        return out("now", f"{waiting} is waiting" if waiting else "")
    if priority == "urgent":
        return out("now", "urgent priority")
    if priority == "low":
        return out("later", "low priority")

    flags = facts.get("flags") or []
    if waiting:
        if kind == "review" and code:
            return out("today", "follow-up review" if facts.get("re_review") else "review requested")
        return out("today", f"{waiting} is waiting")
    if flags:
        return out("today", "")
    if task["impact"] == "blocks":
        return out("today", "blocks someone")
    if priority == "high":
        return out("today", "high priority")
    if not priority and facts.get("priority") == "Highest":
        return out("today", "Highest priority in Jira")

    if left is not None and left <= cfg["week_days"]:
        return out("week", "")
    if facts.get("category") == "In Progress" or kind == "qa":
        return out("week", "" if facts else "QA asked of you")
    if task["origin"] == "meeting":
        return out("week", "from a meeting")
    return out("later", "")


def rank_all(
    tasks: list[dict[str, Any]], config: dict[str, Any], now: datetime | None = None
) -> dict[str, list[Ranked]]:
    cfg, today = settings(config), localtime.today()
    out: dict[str, list[Ranked]] = {t: [] for t in TIERS}
    for task in tasks:
        ranked = rank(task, cfg, today, now)
        out[ranked.tier].append(ranked)
    for rows in out.values():
        rows.sort(key=lambda r: r.sort)
    return out
