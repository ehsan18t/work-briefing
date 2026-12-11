"""Private duplicate-review dependencies for a working copy. Never copied to a hosted workspace."""
from __future__ import annotations

import json
import sqlite3
from typing import Any

# Old snapshot writers do not know about cross-row review dependencies. Make them
# reject this local/base pair rather than letting them write an unguarded closure.
PAIR_PREFIX = "review-duplicates-v1:"
IDENTITY = ("id", "type", "title", "who", "link", "sources_json", "first_seen")


def identity(row: dict[str, Any]) -> list[Any]:
    return [row[c] for c in IDENTITY]


def remember(conn: sqlite3.Connection, subject: dict[str, Any], survivor: dict[str, Any], closed_at: str) -> None:
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_snapshot_fence'").fetchone():
        return  # Ordinary local workspace: the validation and the closure already share this transaction.
    conn.execute("CREATE TABLE IF NOT EXISTS _review_waiting_duplicates ("
                 "id TEXT PRIMARY KEY, closed_at TEXT NOT NULL, subject TEXT NOT NULL, survivor TEXT NOT NULL)")
    conn.execute("INSERT OR REPLACE INTO _review_waiting_duplicates VALUES (?, ?, ?, ?)",
                 (subject["id"], closed_at, json.dumps(identity(subject)), json.dumps(identity(survivor))))
    conn.execute("UPDATE _snapshot_fence SET pair = ? || pair WHERE id = 1 AND substr(pair,1,?) != ?",
                 (PAIR_PREFIX, len(PAIR_PREFIX), PAIR_PREFIX))


def dependencies(conn: sqlite3.Connection) -> dict[str, tuple[str, list[Any], list[Any]]]:
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_review_waiting_duplicates'").fetchone():
        return {}
    return {key: (stamp, json.loads(subject), json.loads(survivor))
            for key, stamp, subject, survivor in conn.execute("SELECT id,closed_at,subject,survivor FROM _review_waiting_duplicates")}
