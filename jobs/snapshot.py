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

from jobs.hrana import FAIL_UNLESS, DatabaseError, GuardFailed, Hrana, Stmt

ENGINE_TABLES = (
    "sync_state", "tasks", "raw_items", "transcripts", "batches",
    "notes", "details", "pages", "patch_logs",
)
# Results before markers: if a large write must be split, tasks and notes land before the raw
# items and transcripts marked processed for them, and cursors in sync_state move last.
WRITE_ORDER = (
    "tasks", "notes", "details", "batches", "patch_logs", "pages", "transcripts", "raw_items", "sync_state",
)
# Tables the website/Worker also writes, and the column every website/Worker write changes.
WEBSITE_WRITES = {"tasks": "revision", "notes": "closed_at", "raw_items": "fetched_at"}
PAGE_ROWS = 500
CHUNK_STATEMENTS = 2000
CHUNK_BYTES = 4_000_000
MERGE_ATTEMPTS = 4


def _quoted(names: Sequence[str]) -> str:
    return ", ".join(f'"{n}"' for n in names)


def download(remote: Hrana, path: str | Path) -> dict[str, int]:
    """Copies the engine tables to a new local SQLite file. Returns the row count per table."""
    path = Path(path)
    if path.exists():
        path.unlink()
    marks = ", ".join("?" for _ in ENGINE_TABLES)
    ddl = remote.execute(
        # Triggers stay remote: they maintain website-only tables such as the search index.
        f"SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type != 'trigger' AND tbl_name IN ({marks}) "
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
        # A task added after sync_state was copied must not collide with the next local allocation.
        max_num = max(
            (int(r[0][2:]) for r in local.execute("SELECT id FROM tasks WHERE id LIKE 'T-%'") if r[0][2:].isdigit()),
            default=0,
        )
        cur_seq = local.execute("SELECT value FROM sync_state WHERE key = 'next_task_seq'").fetchone()
        if max_num + 1 > (_seq(cur_seq[0]) if cur_seq else 0):
            local.execute(
                "INSERT INTO sync_state(key, value) VALUES ('next_task_seq', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (str(max_num + 1),),
            )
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


def _parse_utc(value: Any) -> float:
    s = str(value or "").strip()
    if not s:
        return 0.0
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        from datetime import datetime, timezone

        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return 0.0


def _renumber_collisions(
    remote: Hrana,
    local: sqlite3.Connection,
    base: sqlite3.Connection,
    base_ids: set[str],
    result: Result,
) -> None:
    """A task the website added during the run may have taken an ID this run also used."""
    pk, cols = _pk(base, "tasks")
    local_rows = {k: row for k, row in _rows(local, "tasks", cols, pk).items() if k not in base_ids}
    if not local_rows:
        return
    remote_rows: dict[str, dict[str, Any]] = {}
    new_ids = list(local_rows)
    for i in range(0, len(new_ids), 200):
        part = new_ids[i:i + 200]
        rows = remote.execute(
            f'SELECT {_quoted(cols)} FROM tasks WHERE id IN ({", ".join("?" for _ in part)})', part
        )
        remote_rows |= {r["id"]: r for r in rows}
    # An identical remote row is this run's own write from an earlier chunk or resent batch, not a clash.
    taken = {tid for tid, row in remote_rows.items() if row != local_rows[tid]}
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


def _insert(table: str, row: dict[str, Any]) -> Stmt:
    # A plain insert: a row the website added in the meantime makes it fail, and the merge retries.
    cols = list(row)
    return (f'INSERT INTO "{table}" ({_quoted(cols)}) VALUES ({", ".join("?" for _ in cols)})', [row[c] for c in cols])


def _seq_max(key: str, value: str) -> Stmt:
    """Counters only move forward, whatever the website did since the read."""
    return (
        "INSERT INTO sync_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET "
        "value = CAST(MAX(CAST(sync_state.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)",
        [key, value],
    )


def _conditional(table: str, pk: str, key: Any, row: dict[str, Any] | None, watch: str, seen: Any) -> list[Stmt]:
    """Changes the row only if the website has not touched it since it was read."""
    if row is None:
        sql, args = f'DELETE FROM "{table}" WHERE "{pk}" = ? AND "{watch}" IS ?', [key, seen]
    else:
        cols = [c for c in row if c != pk]
        sql = f'UPDATE "{table}" SET {", ".join(f"{_quoted([c])} = ?" for c in cols)} WHERE "{pk}" = ? AND "{watch}" IS ?'
        args = [row[c] for c in cols] + [key, seen]
    return [(sql, args), (FAIL_UNLESS.format(cond="changes() = 1"), [])]


def _size(stmt: Stmt) -> int:
    return len(stmt[0]) + sum(len(str(a)) for a in stmt[1] if a is not None) + 16


class WriteConflict(DatabaseError):
    """The website changed a row between the read and the write. The merge is redone."""


def _is_conflict(exc: DatabaseError) -> bool:
    if isinstance(exc, WriteConflict):
        return True
    text = str(exc)
    return not isinstance(exc, GuardFailed) and ("integer overflow" in text or "UNIQUE constraint failed" in text)


def write_back(
    remote: Hrana,
    base_path: str | Path,
    local_path: str | Path,
    *,
    guard: str | None = None,
    guard_args: Sequence[Any] = (),
    heartbeat: Stmt | None = None,
) -> Result:
    """Sends the engine's changes since `base_path`, then makes the local file the new base.

    A row the website changed after it was read makes the write fail as a whole, and the
    merge is redone against the newer row, up to MERGE_ATTEMPTS times.
    """
    for attempt in range(MERGE_ATTEMPTS):
        try:
            return _write_back(remote, base_path, local_path, guard, guard_args, heartbeat)
        except DatabaseError as exc:
            if not _is_conflict(exc) or attempt == MERGE_ATTEMPTS - 1:
                raise
    raise WriteConflict("the website kept changing the same rows")


def _write_back(
    remote: Hrana,
    base_path: str | Path,
    local_path: str | Path,
    guard: str | None,
    guard_args: Sequence[Any],
    heartbeat: Stmt | None,
) -> Result:
    result = Result()
    first: list[Stmt] = []
    rest: list[Stmt] = []
    with closing(sqlite3.connect(base_path)) as base, closing(sqlite3.connect(local_path)) as local:
        base_ids = {r[0] for r in base.execute("SELECT id FROM tasks")}
        _renumber_collisions(remote, local, base, base_ids, result)
        fixes: list[tuple[str, str, dict[str, Any]]] = []
        local_deletes: list[tuple[str, str, Any]] = []
        base_updates: list[tuple[str, str, dict[str, Any]]] = []
        base_deletes: list[tuple[str, str, Any]] = []
        for table in WRITE_ORDER:
            # Derive columns from base (the downloaded remote schema) so local auto-migrations
            # never query columns that do not yet exist in base or Turso.
            pk, cols = _pk(base, table)
            watch = WEBSITE_WRITES.get(table)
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
                    first.append(_seq_max(key, mine["value"]))
                    base_updates.append((table, pk, mine))
                    written += 1
                    continue
                if theirs is None:
                    if was is not None and table != "sync_state":
                        kept += 1  # Removed remotely while the run worked on it.
                        base_deletes.append((table, pk, key))
                        local_deletes.append((table, pk, key))
                        continue
                    rest.append(_insert(table, mine) if watch else _upsert(table, pk, mine))
                    base_updates.append((table, pk, mine))
                    written += 1
                    continue
                if table == "tasks" and was is None and theirs != mine:
                    raise WriteConflict(f"task {key} was added remotely before merge")
                if table == "raw_items" and str(theirs.get("source_type") or "") == "calendar":
                    # Calendar rows are written atomically by both Worker live sync and the runner.
                    # Always merge whole-row by parsed UTC fetched_at so item_timestamp and payload_json never split-brain.
                    if _parse_utc(theirs.get("fetched_at")) >= _parse_utc(mine.get("fetched_at")):
                        kept += 1
                        fixes.append((table, pk, theirs))
                        base_updates.append((table, pk, theirs))
                        continue
                    merged = mine
                    if merged == theirs:
                        base_updates.append((table, pk, theirs))
                        continue
                    rest += _conditional(table, pk, key, merged, watch, theirs[watch])
                    base_updates.append((table, pk, merged))
                    written += 1
                    continue
                merged = mine if was is None else {c: theirs[c] if theirs[c] != was[c] else mine[c] for c in cols}
                remote_changed = was is not None and any(theirs[c] != was[c] for c in cols)
                if merged == theirs:
                    if remote_changed:
                        kept += 1
                        fixes.append((table, pk, merged))
                    base_updates.append((table, pk, merged))
                    continue
                if table == "tasks":
                    # Bump revision on any runner update to an existing remote task so web/MCP optimistic concurrency sees it.
                    merged = {**merged, "revision": int(theirs.get("revision") or 1) + 1}
                    fixes.append((table, pk, merged))
                elif remote_changed:
                    fixes.append((table, pk, merged))
                if remote_changed:
                    kept += 1
                base_updates.append((table, pk, merged))
                rest += _conditional(table, pk, key, merged, watch, theirs[watch]) if watch else [_upsert(table, pk, merged)]
                written += 1
            for key in removed:
                theirs = current.get(key)
                if theirs is None:
                    base_deletes.append((table, pk, key))
                    continue
                if theirs != old[key]:
                    kept += 1
                    fixes.append((table, pk, theirs))
                    base_updates.append((table, pk, theirs))
                    continue
                if watch:
                    rest += _conditional(table, pk, key, None, watch, theirs[watch])
                else:
                    rest.append((f'DELETE FROM "{table}" WHERE "{pk}" = ?', [key]))
                base_deletes.append((table, pk, key))
                deleted += 1
            if written:
                result.written[table] = written
            if deleted:
                result.deleted[table] = deleted
            if kept:
                result.kept_remote[table] = kept
        _send(remote, first + rest, guard, guard_args, heartbeat)
        # The engine sees the website's edits and deletions from here on.
        for table, pk, row in fixes:
            stmt = _upsert(table, pk, row)
            local.execute(stmt[0], stmt[1])
        for table, pk, key in local_deletes:
            local.execute(f'DELETE FROM "{table}" WHERE "{pk}" = ?', [key])
        local.commit()
        # Update base in-place (preserving its downloaded Turso schema across checkpoints).
        for table, pk, row in base_updates:
            stmt = _upsert(table, pk, row)
            base.execute(stmt[0], stmt[1])
        for table, pk, key in base_deletes:
            base.execute(f'DELETE FROM "{table}" WHERE "{pk}" = ?', [key])
        base.commit()
    return result


def _send(remote: Hrana, stmts: list[Stmt], guard: str | None, guard_args: Sequence[Any], heartbeat: Stmt | None) -> None:
    """One transaction when it fits, so results and their processed markers land together.

    Only a very large write (an import or a long backfill) is split. WRITE_ORDER then sends
    results before the markers and cursors that depend on them. A conditional write and its
    check are never split apart.
    """
    chunk: list[Stmt] = []
    size = 0
    for stmt in stmts:
        s = _size(stmt)
        is_check = stmt[0].startswith("SELECT CASE WHEN (changes()")
        if chunk and not is_check and (len(chunk) >= CHUNK_STATEMENTS or size + s > CHUNK_BYTES):
            remote.transaction(chunk + ([heartbeat] if heartbeat else []), guard, guard_args)
            chunk, size = [], 0
        chunk.append(stmt)
        size += s
    if chunk:
        remote.transaction(chunk + ([heartbeat] if heartbeat else []), guard, guard_args)
