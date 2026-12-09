"""Runs the local engine on a copy of the workspace database, then writes back only what changed.

`download` copies the engine's tables from Turso into a local SQLite file, so the existing
engine and its tests run unchanged. `write_back` compares the engine's result with the copy it
started from and sends only the changed rows. A column the website changed during the run keeps
the website's value: the merge is three-way, per column, against the current remote row.
"""
from __future__ import annotations

import shutil
import sqlite3
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

from jobs.hrana import Hrana, Stmt

ENGINE_TABLES = (
    "sync_state", "tasks", "raw_items", "transcripts", "batches",
    "notes", "details", "pages", "patch_logs",
)
# Data before checkpoints: cursors in sync_state move only after the data they cover is stored.
WRITE_ORDER = (
    "raw_items", "transcripts", "batches", "notes", "details", "tasks", "pages", "patch_logs", "sync_state",
)
PAGE_ROWS = 500
CHUNK_STATEMENTS = 120
CHUNK_BYTES = 1_500_000


def _quoted(names: Sequence[str]) -> str:
    return ", ".join(f'"{n}"' for n in names)


def download(remote: Hrana, path: str | Path) -> dict[str, int]:
    """Copies the engine tables to a new local SQLite file. Returns the row count per table."""
    path = Path(path)
    if path.exists():
        path.unlink()
    marks = ", ".join("?" for _ in ENGINE_TABLES)
    ddl = remote.execute(
        f"SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name IN ({marks}) "
        "ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid",
        ENGINE_TABLES,
    )
    counts: dict[str, int] = {}
    with closing(sqlite3.connect(path)) as local:
        for row in ddl:
            local.execute(row["sql"])
        for table in ENGINE_TABLES:
            last, total = 0, 0
            while True:
                rows = remote.execute(
                    f'SELECT rowid AS "__rowid", * FROM "{table}" WHERE rowid > ? ORDER BY rowid LIMIT {PAGE_ROWS}',
                    (last,),
                )
                if not rows:
                    break
                cols = [c for c in rows[0] if c != "__rowid"]
                local.executemany(
                    f'INSERT INTO "{table}" ({_quoted(cols)}) VALUES ({", ".join("?" for _ in cols)})',
                    [tuple(r[c] for c in cols) for r in rows],
                )
                last = rows[-1]["__rowid"]
                total += len(rows)
                if len(rows) < PAGE_ROWS:
                    break
            counts[table] = total
        local.commit()
    return counts


def copy(src: str | Path, dst: str | Path) -> None:
    shutil.copyfile(src, dst)


def _pk(conn: sqlite3.Connection, table: str) -> tuple[str, list[str]]:
    info = conn.execute(f'PRAGMA table_info("{table}")').fetchall()
    pk = [r[1] for r in info if r[5] == 1]
    if len(pk) != 1:
        raise RuntimeError(f"{table} needs a single-column primary key.")
    return pk[0], [r[1] for r in info]


def _rows(conn: sqlite3.Connection, table: str, cols: list[str], pk: str) -> dict[Any, dict[str, Any]]:
    cur = conn.execute(f'SELECT {_quoted(cols)} FROM "{table}"')
    return {row[cols.index(pk)]: dict(zip(cols, row)) for row in cur}


@dataclass
class Result:
    written: dict[str, int] = field(default_factory=dict)
    deleted: dict[str, int] = field(default_factory=dict)
    kept_remote: dict[str, int] = field(default_factory=dict)
    renumbered: list[tuple[str, str]] = field(default_factory=list)

    @property
    def changes(self) -> int:
        return sum(self.written.values()) + sum(self.deleted.values())


def _seq(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def _renumber_collisions(remote: Hrana, local: sqlite3.Connection, base_ids: set[str], result: Result) -> None:
    """A task the website added during the run may have taken an ID this run also used."""
    new_ids = [r[0] for r in local.execute("SELECT id FROM tasks") if r[0] not in base_ids]
    if not new_ids:
        return
    taken: set[str] = set()
    for i in range(0, len(new_ids), 200):
        part = new_ids[i:i + 200]
        rows = remote.execute(f"SELECT id FROM tasks WHERE id IN ({', '.join('?' for _ in part)})", part)
        taken |= {r["id"] for r in rows}
    if not taken:
        return
    remote_seq = remote.execute("SELECT value FROM sync_state WHERE key = 'next_task_seq'")
    local_seq = local.execute("SELECT value FROM sync_state WHERE key = 'next_task_seq'").fetchone()
    seq = max(_seq(remote_seq[0]["value"]) if remote_seq else 1, _seq(local_seq[0]) if local_seq else 1)
    for old in sorted(taken):
        while True:
            new = f"T-{seq:03d}"
            seq += 1
            exists_remote = remote.execute("SELECT 1 FROM tasks WHERE id = ?", (new,))
            exists_local = local.execute("SELECT 1 FROM tasks WHERE id = ?", (new,)).fetchone()
            if not exists_remote and not exists_local:
                break
        local.execute("UPDATE tasks SET id = ? WHERE id = ?", (new, old))
        local.execute("UPDATE details SET parent = ? WHERE parent = ?", (new, old))
        result.renumbered.append((old, new))
    local.execute(
        "INSERT INTO sync_state(key, value) VALUES ('next_task_seq', ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (str(seq),),
    )
    local.commit()


def _fetch_remote(remote: Hrana, table: str, pk: str, keys: list[Any], cols: list[str]) -> dict[Any, dict[str, Any]]:
    found: dict[Any, dict[str, Any]] = {}
    for i in range(0, len(keys), 200):
        part = keys[i:i + 200]
        rows = remote.execute(
            f'SELECT {_quoted(cols)} FROM "{table}" WHERE "{pk}" IN ({", ".join("?" for _ in part)})', part
        )
        found |= {r[pk]: r for r in rows}
    return found


def _upsert(table: str, pk: str, row: dict[str, Any]) -> Stmt:
    cols = list(row)
    sets = ", ".join(f'"{c}" = excluded."{c}"' for c in cols if c != pk)
    return (
        f'INSERT INTO "{table}" ({_quoted(cols)}) VALUES ({", ".join("?" for _ in cols)}) '
        f'ON CONFLICT("{pk}") DO UPDATE SET {sets}',
        [row[c] for c in cols],
    )


def _size(stmt: Stmt) -> int:
    return len(stmt[0]) + sum(len(str(a)) for a in stmt[1] if a is not None) + 16


def write_back(
    remote: Hrana,
    base_path: str | Path,
    local_path: str | Path,
    *,
    guard: str | None = None,
    guard_args: Sequence[Any] = (),
    heartbeat: Stmt | None = None,
) -> Result:
    """Sends the engine's changes since `base_path`, then makes the local file the new base."""
    result = Result()
    first: list[Stmt] = []
    rest: list[Stmt] = []
    with closing(sqlite3.connect(base_path)) as base, closing(sqlite3.connect(local_path)) as local:
        base_ids = {r[0] for r in base.execute("SELECT id FROM tasks")}
        _renumber_collisions(remote, local, base_ids, result)
        fixes: list[tuple[str, str, dict[str, Any]]] = []
        for table in WRITE_ORDER:
            pk, cols = _pk(local, table)
            old, new = _rows(base, table, cols, pk), _rows(local, table, cols, pk)
            changed = [k for k, row in new.items() if old.get(k) != row]
            removed = [k for k in old if k not in new]
            if not changed and not removed:
                continue
            current = _fetch_remote(remote, table, pk, changed + removed, cols)
            written = deleted = kept = 0
            for key in changed:
                mine, was, theirs = new[key], old.get(key), current.get(key)
                if table == "sync_state" and str(key).startswith("next_"):
                    value = str(max(_seq(mine["value"]), _seq(theirs["value"]) if theirs else 0))
                    first.append(_upsert(table, pk, {"key": key, "value": value}))
                    written += 1
                    continue
                if theirs is None:
                    if was is not None and table != "sync_state":
                        kept += 1  # Removed remotely while the run worked on it.
                        continue
                    merged = mine
                elif was is None:
                    merged = mine
                else:
                    merged = {c: theirs[c] if theirs[c] != was[c] else mine[c] for c in cols}
                    if any(theirs[c] != was[c] for c in cols):
                        kept += 1
                        fixes.append((table, pk, merged))
                    if merged == theirs:
                        continue
                rest.append(_upsert(table, pk, merged))
                written += 1
            for key in removed:
                theirs = current.get(key)
                if theirs is None:
                    continue
                if theirs != old[key]:
                    kept += 1
                    continue
                rest.append((f'DELETE FROM "{table}" WHERE "{pk}" = ?', [key]))
                deleted += 1
            if written:
                result.written[table] = written
            if deleted:
                result.deleted[table] = deleted
            if kept:
                result.kept_remote[table] = kept
        _send(remote, first + rest, guard, guard_args, heartbeat)
        # The engine sees the website's edits from here on.
        for table, pk, row in fixes:
            stmt = _upsert(table, pk, row)
            local.execute(stmt[0], stmt[1])
        local.commit()
    copy(local_path, base_path)
    return result


def _send(remote: Hrana, stmts: list[Stmt], guard: str | None, guard_args: Sequence[Any], heartbeat: Stmt | None) -> None:
    chunk: list[Stmt] = []
    size = 0
    for stmt in stmts:
        s = _size(stmt)
        if chunk and (len(chunk) >= CHUNK_STATEMENTS or size + s > CHUNK_BYTES):
            remote.transaction(chunk + ([heartbeat] if heartbeat else []), guard, guard_args)
            chunk, size = [], 0
        chunk.append(stmt)
        size += s
    if chunk:
        remote.transaction(chunk + ([heartbeat] if heartbeat else []), guard, guard_args)
