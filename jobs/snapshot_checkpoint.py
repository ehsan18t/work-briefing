"""Durable commit receipts for the offline engine's three-way merge.

The workspace needs only its existing meta table, not a row per task or a migration.
Each transaction swaps the single current token. Its intended baselines live in the
private base.db *before* sending; the token, not mutable workspace data, proves commit.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from typing import Any, Callable, Sequence

from core.review_duplicates import PAIR_PREFIX
from jobs.hrana import DatabaseError, Hrana, Stmt

TOKEN = "COALESCE((SELECT value FROM meta WHERE key = 'snapshot_write_token'), '')"
IDLE = "NOT EXISTS (SELECT 1 FROM runs WHERE state IN ('queued', 'dispatched', 'running'))"
# Runs are append-only. Include claims/takeovers as well as newly created runs: older
# hosted runners will not update our token, but they all claim a run before writing.
HISTORY = "(SELECT COUNT(*) || ':' || COALESCE(SUM(claim_gen), 0) FROM runs)"
STALE = "Another engine write or refresh intervened; this snapshot must not be pushed."
LEGACY = "This snapshot has no compatible write fence."

# Changes to apply to base/local if and only if the remote transaction committed.
Edits = list[dict[str, Any]]


class StaleSnapshot(DatabaseError):
    """A stale or unidentifiable snapshot must not write."""


def read(remote: Hrana, manual: bool) -> tuple[str, str | None]:
    if not manual:
        return remote.execute(f"SELECT {TOKEN} AS token")[0]["token"], None
    row = remote.execute(f"SELECT {TOKEN} AS token, {HISTORY} AS history, {IDLE} AS idle")[0]
    if not row["idle"]:
        raise StaleSnapshot("A refresh is active; wait for it to finish.")
    return row["token"], row["history"]


def _workspace(remote: Hrana) -> str:
    # Bind a real Hrana database without storing credentials or endpoint text.
    return hashlib.sha256(remote.endpoint.encode()).hexdigest()


def finish_download(remote: Hrana, db: sqlite3.Connection, fence: tuple[str, str | None]) -> None:
    if read(remote, fence[1] is not None) != fence:
        raise StaleSnapshot(STALE)
    db.execute("CREATE TABLE _snapshot_fence (id INTEGER PRIMARY KEY CHECK(id = 1), "
               "token TEXT NOT NULL, history TEXT, pending TEXT, pair TEXT NOT NULL, workspace TEXT NOT NULL)")
    db.execute("INSERT INTO _snapshot_fence(id, token, history, pair, workspace) VALUES (1, ?, ?, ?, ?)",
               (*fence, uuid.uuid4().hex, _workspace(remote)))
    db.execute("CREATE TABLE _snapshot_written_tasks (id TEXT PRIMARY KEY)")


class Checkpoint:
    def __init__(self, remote: Hrana, base: sqlite3.Connection, local: sqlite3.Connection,
                 manual: bool, guard: str | None, args: Sequence[Any], apply: Callable[[Edits], None]):
        for db in [base, local]:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_snapshot_fence'").fetchone():
                raise StaleSnapshot(LEGACY)
        state = base.execute("SELECT token, history, pending, pair, workspace FROM _snapshot_fence WHERE id=1").fetchone()
        if not state or (manual and state[1] is None):
            raise StaleSnapshot(LEGACY)
        pair = local.execute("SELECT pair FROM _snapshot_fence WHERE id=1").fetchone()
        if not pair or pair[0] not in (state[3], PAIR_PREFIX + state[3]) or state[4] != _workspace(remote):
            raise StaleSnapshot("The base, working copy and destination workspace do not match.")
        if pair[0].startswith(PAIR_PREFIX) and not local.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_review_waiting_duplicates'"
        ).fetchone():
            raise StaleSnapshot("The protected waiting-note review evidence is missing. Pull a fresh copy before retrying.")
        self.remote, self.base, self.apply = remote, base, apply
        self.token, self.history, pending = state[:3]
        self.guard, self.args = guard, args
        current = self._current()
        if pending:
            receipt, edits = json.loads(pending)
            retired = "retired:" + receipt
            if current == self.token:
                # A read of the old token alone cannot prove a delayed request won't
                # still commit. Arbitrate in a transaction before replacing its journal.
                current = self._swap(retired, [])
            if current == receipt:
                self._ack(receipt, edits)
                return
            if current == retired:
                self._ack(retired, [])
                return
        if current != self.token:
            # This includes a lost acknowledgement followed by another engine's commit.
            # Neither guessing by row contents nor discarding the journal is safe.
            raise StaleSnapshot(STALE)

    def _current(self) -> str:
        token, history = read(self.remote, self.history is not None)
        if history != self.history:
            raise StaleSnapshot(STALE)
        return token

    def validate(self) -> None:
        if self._current() != self.token:
            raise StaleSnapshot(STALE)

    def _ack(self, receipt: str, edits: Edits) -> None:
        with self.base:
            self.apply(edits)
            self.base.executemany("INSERT OR IGNORE INTO _snapshot_written_tasks VALUES (?)",
                                  [(e["key"],) for e in edits if e["table"] == "tasks" and e["action"]])
            self.base.execute("UPDATE _snapshot_fence SET token=?, pending=NULL WHERE id=1", (receipt,))
        self.token = receipt

    def _swap(self, receipt: str, stmts: list[Stmt]) -> str:
        cond = f"{TOKEN} = ?"
        values = [self.token]
        if self.history is not None:
            cond += f" AND {IDLE} AND {HISTORY} = ?"
            values.append(self.history)
        if self.guard:
            cond += f" AND ({self.guard})"
            values.extend(self.args)
        record = ("INSERT INTO meta(key, value) VALUES ('snapshot_write_token', ?) "
                  "ON CONFLICT(key) DO UPDATE SET value=excluded.value", [receipt])
        try:
            self.remote.transaction([*stmts, record], cond, values)
        except DatabaseError:
            current = self._current()
            if current == self.token:
                raise
            return current  # May be our own already-committed request (including transport resend).
        return receipt

    def send(self, stmts: list[Stmt], edits: Edits) -> None:
        receipt = uuid.uuid4().hex
        with self.base:
            self.base.execute("UPDATE _snapshot_fence SET pending=? WHERE id=1",
                              (json.dumps([receipt, edits], separators=(",", ":")),))
        if self._swap(receipt, stmts) != receipt:
            raise StaleSnapshot(STALE)
        self._ack(receipt, edits)
