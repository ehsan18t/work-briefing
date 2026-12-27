"""Runs the local engine on a copy of the workspace database, then writes back only what changed.

`download` copies the engine's tables from Turso into a local SQLite file, so the existing
engine and its tests run unchanged. `write_back` compares the engine's result with the copy it
started from and sends only the changed rows. A column the website changed during the run keeps
the website's value. Existing tasks merge values with their ownership/evidence and unrelated
facts by key; other tables merge per column against the current remote row.
"""
from __future__ import annotations

import json
import shutil
import sqlite3
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterator, Sequence

from core import review_duplicates
from jobs import snapshot_checkpoint as journal
from jobs.hrana import FAIL_UNLESS, DatabaseError, GuardFailed, Hrana, Stmt
from jobs.task_merge import merge_task

ENGINE_TABLES = (
    "sync_state", "tasks", "raw_items", "transcripts", "batches",
    "notes", "details", "pages", "patch_logs", "meeting_briefs",
)
OPTIONAL_ENGINE_TABLES = frozenset({"meeting_briefs"})
# Results before markers: if a large write must be split, tasks and notes land before the raw
# items and transcripts marked processed for them, and cursors in sync_state move last.
WRITE_ORDER = (
    "tasks", "notes", "details", "batches", "patch_logs", "pages", "transcripts", "raw_items", "meeting_briefs", "sync_state",
)
# Tables the website/Worker also writes, and the column every website/Worker write changes.
WEBSITE_WRITES = {"tasks": "revision", "notes": "closed_at", "raw_items": "fetched_at"}
PAGE_ROWS = 500
CHUNK_STATEMENTS = 2000
CHUNK_BYTES = 4_000_000
MERGE_ATTEMPTS = 4
CALENDAR_EPOCH = "SELECT value FROM sync_state WHERE key = 'calendar_epoch'"


def _quoted(names: Sequence[str]) -> str:
    return ", ".join(f'"{n}"' for n in names)


def _table_exists(conn: sqlite3.Connection, table: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
    ).fetchone() is not None


def download(remote: Hrana, path: str | Path, *, require_idle: bool = False) -> dict[str, int]:
    """Copies the engine tables to a new local SQLite file. Returns the row count per table."""
    fence = journal.read(remote, require_idle)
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
    present = {row["name"] for row in ddl if row["type"] == "table"}
    counts: dict[str, int] = {}
    with closing(sqlite3.connect(path)) as local:
        for row in ddl:
            local.execute(row["sql"])
        for table in ENGINE_TABLES:
            if table in OPTIONAL_ENGINE_TABLES and table not in present:
                continue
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
        # Only private snapshot metadata, not a remote migration/write. A
        # user-editable Jira setting must not opt a hosted workspace into a
        # representation its other runners cannot safely consume.
        floor = remote.execute("SELECT value FROM meta WHERE key='min_job_version'")
        local.execute("CREATE TABLE _jira_format (min_job_version INTEGER NOT NULL)")
        local.execute("INSERT INTO _jira_format VALUES (?)", (int(floor[0]["value"]) if floor else 1,))
        journal.finish_download(remote, local, fence)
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
    waiting_kept_open: list[str] = field(default_factory=list)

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
    # Committed inserts are already in base when we get here (see Checkpoint).
    # A matching title, source or even byte-identical row is not an ownership receipt.
    source_ids = [row["source_id"] for row in local_rows.values() if row["source_id"] is not None]
    if source_ids and _fetch_remote(remote, "tasks", "source_id", source_ids, ["source_id"]):
        raise journal.StaleSnapshot("A new source task already exists without this snapshot's commit receipt.")
    taken = set()
    new_ids = list(local_rows)
    for i in range(0, len(new_ids), 200):
        part = new_ids[i:i + 200]
        rows = remote.execute(f'SELECT id FROM tasks WHERE id IN ({", ".join("?" for _ in part)})', part)
        taken.update(r["id"] for r in rows)
    if not taken:
        return
    remote_seq = remote.execute("SELECT value FROM sync_state WHERE key = 'next_task_seq'")
    local_seq = local.execute("SELECT value FROM sync_state WHERE key = 'next_task_seq'").fetchone()
    seq = max(_seq(remote_seq[0]["value"]) if remote_seq else 1, _seq(local_seq[0]) if local_seq else 1)
    remapped: dict[str, str] = {}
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
        remapped[old] = new
        result.renumbered.append((old, new))
    if remapped and _table_exists(local, "meeting_briefs"):
        for brief_key, raw_json in local.execute("SELECT brief_key, brief_json FROM meeting_briefs").fetchall():
            try:
                brief = json.loads(raw_json)
            except (TypeError, ValueError):
                continue
            if not isinstance(brief, dict):
                continue
            changed = False
            for section in ("open_tasks", "done_since_last"):
                entries = brief.get(section)
                if isinstance(entries, list):
                    for item in entries:
                        if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"] in remapped:
                            item["id"] = remapped[item["id"]]
                            changed = True
            bullets = brief.get("prep_bullets")
            if isinstance(bullets, list):
                for bullet in bullets:
                    if isinstance(bullet, dict) and isinstance(bullet.get("refs"), list):
                        new_refs = [remapped.get(r, r) if isinstance(r, str) else r for r in bullet["refs"]]
                        if new_refs != bullet["refs"]:
                            bullet["refs"] = new_refs
                            changed = True
            if changed:
                local.execute(
                    "UPDATE meeting_briefs SET brief_json = ? WHERE brief_key = ?",
                    (json.dumps(brief, ensure_ascii=False), brief_key),
                )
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


def _duplicate_guard(rule: tuple[str, list[Any], list[Any]], base: dict, local: dict, remote: dict) -> Stmt | None:
    _, subject, survivor = rule
    sid, tid = subject[0], survivor[0]

    def matches(rows: dict, key: str, expected: list[Any]) -> bool:
        return key in rows and review_duplicates.identity(rows[key]) == expected

    # A newly inserted survivor will be written ahead of any dependent closure, even
    # in split checkpoints. A deleted, changed or closed remote survivor is not one.
    if (not matches(local, sid, subject) or not matches(local, tid, survivor) or local[tid]["closed_at"] is not None
        or (sid in remote and not matches(remote, sid, subject))
        or (tid not in remote and tid in base)
        or (tid in remote and (not matches(remote, tid, survivor) or remote[tid]["closed_at"] is not None))):
        return None
    same = " AND ".join(f'"{c}" IS ?' for c in review_duplicates.IDENTITY)
    condition = f"EXISTS (SELECT 1 FROM notes WHERE closed_at IS NULL AND {same})"
    args = list(survivor)
    if sid in remote:
        condition += f" AND EXISTS (SELECT 1 FROM notes WHERE closed_at IS NULL AND {same})"
        args.extend(subject)
    return FAIL_UNLESS.format(cond=condition), args


def _size(stmt: Stmt) -> int:
    return len(stmt[0]) + sum(len(str(a)) for a in stmt[1] if a is not None) + 16


class WriteConflict(DatabaseError):
    """The website changed a row between the read and the write. The merge is redone."""


def _is_conflict(exc: DatabaseError) -> bool:
    if isinstance(exc, WriteConflict):
        return True
    text = str(exc)
    return not isinstance(exc, GuardFailed) and ("integer overflow" in text or "UNIQUE constraint failed" in text)


@contextmanager
def write_lock(base_path: str | Path) -> Iterator[None]:
    """Serialize writes to a private snapshot pair, also with an already-running older push."""
    with closing(sqlite3.connect(str(base_path) + ".push-lock", timeout=0)) as lock:
        try:
            lock.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as exc:
            raise DatabaseError("Could not lock the snapshot; another push may still be running.") from exc
        yield


def write_back(
    remote: Hrana,
    base_path: str | Path,
    local_path: str | Path,
    *,
    guard: str | None = None,
    guard_args: Sequence[Any] = (),
    heartbeat: Stmt | None = None,
    require_idle: bool = False,
) -> Result:
    """Send only the engine's edits. Advance their baselines one proven commit at a time.

    The private base is also the recovery journal. Only one caller may push the same
    pair of files at a time; SQLite releases the sidecar lock even on process death.
    """
    with write_lock(base_path):
        result = Result()
        for attempt in range(MERGE_ATTEMPTS):
            try:
                _write_back(remote, base_path, local_path, guard, guard_args, heartbeat, require_idle, result)
                return result
            except DatabaseError as exc:
                if not _is_conflict(exc) or attempt == MERGE_ATTEMPTS - 1:
                    raise
    raise WriteConflict("the website kept changing the same rows")


def _apply(base: sqlite3.Connection, local: sqlite3.Connection, edits: journal.Edits) -> None:
    """Apply confirmed rows. Local commits first so a crash can safely replay the journal."""
    with local:
        for e in edits:
            if "fix_from" not in e:
                continue
            table, pk, key, after, before = e["table"], e["pk"], e["key"], e["row"], e["fix_from"]
            cols = list(before if before is not None else after)
            actual = local.execute(f'SELECT {_quoted(cols)} FROM "{table}" WHERE "{pk}"=?', (key,)).fetchone()
            actual = None if actual is None else dict(zip(cols, actual))
            if actual == after:
                continue  # A previous acknowledgement got as far as the local commit.
            target = after
            if actual != before:
                # The operator may have edited the private copy since a lost response.
                # Carry independent edits forward; never erase an ambiguous local edit.
                if actual is None or before is None or after is None:
                    raise journal.StaleSnapshot("The local copy changed during checkpoint recovery; kept it untouched.")
                if table == "tasks":
                    target = merge_task(before, actual, after, recovering=True)
                else:
                    if any(actual[c] != before[c] and after[c] != before[c] and actual[c] != after[c] for c in cols):
                        raise journal.StaleSnapshot("The local copy changed during checkpoint recovery; kept it untouched.")
                    target = {c: actual[c] if actual[c] != before[c] else after[c] for c in cols}
            _put(local, table, pk, key, target)
    for e in edits:
        _put(base, e["table"], e["pk"], e["key"], e["row"])


def _put(db: sqlite3.Connection, table: str, pk: str, key: Any, row: dict[str, Any] | None) -> None:
    if row is None:
        db.execute(f'DELETE FROM "{table}" WHERE "{pk}"=?', (key,))
    else:
        sql, args = _upsert(table, pk, row)
        db.execute(sql, args)


# A guarded row operation and its changes() check are indivisible in a split write.
Operation = tuple[list[Stmt], dict[str, Any]]


def _write_back(
    remote: Hrana,
    base_path: str | Path,
    local_path: str | Path,
    guard: str | None,
    guard_args: Sequence[Any],
    heartbeat: Stmt | None,
    require_idle: bool,
    result: Result,
) -> None:
    first: list[Operation] = []
    rest: list[Operation] = []
    adopted: journal.Edits = []
    with closing(sqlite3.connect(base_path)) as base, closing(sqlite3.connect(local_path)) as local:
        def apply(edits: journal.Edits) -> None:
            _apply(base, local, edits)
            for e in edits:
                if e["action"]:
                    counts = result.written if e["action"] == "written" else result.deleted
                    counts[e["table"]] = counts.get(e["table"], 0) + 1
                if e.get("waiting_kept_open"):
                    result.waiting_kept_open.append(e["key"])
                if e["kept"]:
                    result.kept_remote[e["table"]] = result.kept_remote.get(e["table"], 0) + 1

        # Only the Worker rotates this marker. Check before even recovering a
        # pending receipt; an account switch also rotates the remote journal token.
        epoch = base.execute(CALENDAR_EPOCH).fetchone()
        if epoch != local.execute(CALENDAR_EPOCH).fetchone():
            raise journal.StaleSnapshot("The calendar account marker changed in this copy. Pull a fresh snapshot.")
        if require_idle and remote.execute(CALENDAR_EPOCH) != ([{"value": epoch[0]}] if epoch else []):
            raise journal.StaleSnapshot(journal.STALE)
        checkpoint = journal.Checkpoint(remote, base, local, require_idle, guard, guard_args, apply)
        base_ids = {r[0] for r in base.execute("SELECT id FROM tasks")}
        _renumber_collisions(remote, local, base, base_ids, result)
        for table in WRITE_ORDER:
            if table in OPTIONAL_ENGINE_TABLES and not _table_exists(base, table):
                continue
            # Use the downloaded schema, not columns added by the local engine.
            pk, cols = _pk(base, table)
            watch = WEBSITE_WRITES.get(table)
            old, new = _rows(base, table, cols, pk), _rows(local, table, cols, pk)
            changed = [k for k, row in new.items() if old.get(k) != row]
            removed = [k for k in old if k not in new]
            if not changed and not removed:
                continue
            rules = {}
            targets = []
            if table == "notes":
                rules = {k: r for k, r in review_duplicates.dependencies(local).items()
                         if k in new and new[k]["closed_at"] == r[0]}
                changed.sort(key=lambda k: k in rules)  # Open inserts precede guarded duplicate closures.
                targets = [rules[k][2][0] for k in changed if k in rules]
            current = _fetch_remote(remote, table, pk, list(dict.fromkeys(changed + removed + targets)), cols)

            def record(key: Any, row: dict[str, Any] | None, stmts: list[Stmt] | None = None,
                       *, kept: bool = False, counter: bool = False) -> None:
                held = False
                if stmts and key in rules and row is not None and row["closed_at"] == rules[key][0]:
                    check = _duplicate_guard(rules[key], old, new, current)
                    if check:
                        stmts = [check, *stmts]  # Indivisible with the subject write, including across split checkpoints.
                    elif key in current:
                        theirs = current[key]
                        row = ({**row, "closed_at": theirs["closed_at"]}
                               if review_duplicates.identity(theirs) == rules[key][1] else theirs)
                        stmts = _conditional(table, pk, key, row, "closed_at", theirs["closed_at"]) if row != theirs else None
                        kept = True
                    else:
                        row = {**row, "closed_at": None}  # Keep a newly extracted subject, but open.
                        stmts, kept = [_insert(table, row)], True
                    held = check is None and row["closed_at"] is None
                action = ("deleted" if row is None else "written") if stmts else None
                e = {"table": table, "pk": pk, "key": key, "row": row, "action": action, "kept": kept}
                if held:
                    e["waiting_kept_open"] = True
                if new.get(key) != row:
                    e["fix_from"] = new.get(key)
                if stmts:
                    (first if counter else rest).append((stmts, e))
                else:
                    adopted.append(e)

            # Carry the updated survivor into the local copy too, so another manual review
            # doesn't promise the same stale survivor. Other remote notes are outside this delta.
            for target in set(targets).difference(changed, removed):
                if old.get(target) != current.get(target):
                    record(target, current.get(target), kept=True)
            for key in changed:
                mine, was, theirs = new[key], old.get(key), current.get(key)
                if table == "sync_state" and str(key).startswith("next_"):
                    record(key, mine, [_seq_max(key, mine["value"])], counter=True)
                    continue
                if theirs is None:
                    if was is not None and table != "sync_state":
                        record(key, None, kept=True)  # Removed remotely while the run worked.
                    else:
                        record(key, mine, [_insert(table, mine)])
                    continue
                if table == "tasks" and was is None:
                    raise WriteConflict(f"task {key} was added remotely before merge")
                if was is None and table in {"notes", "details", "patch_logs", "batches"}:
                    # A pre-fence manual/import tool can reuse generated IDs, too.
                    raise journal.StaleSnapshot("An engine record with the same generated ID already exists.")
                if table == "raw_items" and str(theirs.get("source_type") or "") == "calendar":
                    # Calendar item_timestamp and payload_json must always travel together.
                    if _parse_utc(theirs.get("fetched_at")) >= _parse_utc(mine.get("fetched_at")):
                        record(key, theirs, kept=True)
                        continue
                    merged = mine
                elif table == "tasks":
                    merged = merge_task(was, mine, theirs)
                else:
                    merged = mine if was is None else {c: theirs[c] if theirs[c] != was[c] else mine[c] for c in cols}
                remote_changed = was is not None and theirs != was
                if merged == theirs:
                    record(key, theirs, kept=remote_changed)
                    continue
                if table == "tasks":
                    merged = {**merged, "revision": int(theirs.get("revision") or 1) + 1}
                stmts = _conditional(table, pk, key, merged, watch, theirs[watch]) if watch else [_upsert(table, pk, merged)]
                record(key, merged, stmts, kept=remote_changed)
            for key in removed:
                theirs = current.get(key)
                if theirs is None:
                    record(key, None)
                elif theirs != old[key]:
                    record(key, theirs, kept=True)
                elif watch:
                    record(key, None, _conditional(table, pk, key, None, watch, theirs[watch]))
                else:
                    record(key, None, [(f'DELETE FROM "{table}" WHERE "{pk}" = ?', [key])])

        for stmts, edits in _chunks(first + rest):
            if heartbeat:
                stmts.append(heartbeat)
            checkpoint.send(stmts, edits)
        # A web edit/delete to an already acknowledged task need not be in today's
        # local delta. Re-read it before closing the checkpoint, including after a
        # process restart. Only committed IDs live here, never guessed identities.
        keys = [r[0] for r in base.execute("SELECT id FROM _snapshot_written_tasks")]
        if keys:
            pk, cols = _pk(base, "tasks")
            current = _fetch_remote(remote, "tasks", pk, keys, cols)
            planned = {e["key"]: e for e in adopted if e["table"] == "tasks"}
            for key in keys:
                row = base.execute(f'SELECT {_quoted(cols)} FROM tasks WHERE id=?', (key,)).fetchone()
                was = dict(zip(cols, row)) if row is not None else None
                theirs = current.get(key)
                if key in planned:
                    # A second website edit may have landed since this no-write
                    # resolution was planned. Apply only its newest version.
                    e = planned[key]
                    before = e.pop("fix_from", e["row"])
                    e["row"] = theirs
                    if before != theirs:
                        e["fix_from"] = before
                        e["kept"] = True
                elif was != theirs:
                    adopted.append({"table": "tasks", "pk": pk, "key": key, "row": theirs,
                                    "action": None, "kept": True, "fix_from": was})
        checkpoint.validate()  # A no-op push must not report success on a stale base, either.
        with base:
            apply(adopted)
            base.execute("DELETE FROM _snapshot_written_tasks")


def _chunks(operations: list[Operation]) -> Iterator[tuple[list[Stmt], journal.Edits]]:
    """Budget estimated data SQL, not exact wire bytes. A single row is indivisible.

    The receipt, optional heartbeat and Hrana transaction/guard framing are extra.
    """
    chunk: list[Stmt] = []
    edits: journal.Edits = []
    size = 0
    for stmts, edit in operations:
        n = sum(_size(stmt) for stmt in stmts)
        if chunk and (len(chunk) + len(stmts) > CHUNK_STATEMENTS or size + n > CHUNK_BYTES):
            yield chunk, edits
            chunk, edits, size = [], [], 0
        chunk.extend(stmts)
        edits.append(edit)
        size += n
    if chunk:
        yield chunk, edits
