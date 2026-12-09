"""Versioned SQL migrations for the control and workspace databases."""
from __future__ import annotations

import re
from pathlib import Path

from jobs.hrana import Hrana, utc_now

ROOT = Path(__file__).resolve().parent.parent / "migrations"


def statements(sql: str) -> list[str]:
    body = "\n".join(line for line in sql.splitlines() if not line.strip().startswith("--"))
    return [s.strip() for s in re.split(r";\s*\n", body + "\n") if s.strip()]


def files(kind: str) -> list[tuple[int, str, str]]:
    out = []
    for path in sorted((ROOT / kind).glob("*.sql")):
        out.append((int(path.name.split("_", 1)[0]), path.name, path.read_text(encoding="utf-8")))
    return out


def latest(kind: str) -> int:
    return max(v for v, _, _ in files(kind))


def apply(db: Hrana, kind: str) -> list[str]:
    """Applies every migration the database has not recorded. Returns the names applied."""
    db.execute(
        "CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)"
    )
    done = {r["version"] for r in db.execute("SELECT version FROM _migrations")}
    applied = []
    for version, name, sql in files(kind):
        if version in done:
            continue
        stmts = [(s, ()) for s in statements(sql)]
        stmts.append(("INSERT INTO _migrations(version, name, applied_at) VALUES (?, ?, ?)", (version, name, utc_now())))
        db.transaction(stmts)
        applied.append(name)
    return applied
