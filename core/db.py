from __future__ import annotations

import json
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

from core import localtime, meeting_progress

VALID_STATUSES = {
    "open",
    "in_progress",
    "waiting",
    "suggested_done",
    "completed",
    "cancelled",
}
ACTIVE_STATUSES = ("open", "in_progress", "waiting", "suggested_done")
CLOSED_STATUSES = ("completed", "cancelled")
VALID_PRIORITIES = {"urgent", "high", "medium", "low"}
VALID_ORIGINS = {
    "meeting",
    "chat_dm",
    "chat_group",
    "chat_channel",
    "announcement",
    "email",
    "calendar",
    "github",
    "jira",
    "other",
}
VALID_CATEGORIES = {
    "requirement",
    "action",
    "pr_review",
    "qa",
    "admin",
    "learning",
}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _parts_key(file_id: str) -> str:
    return f"transcript_parts:{file_id}"


_PENDING_SOURCE = """
    file_id = :file_id AND status = 'pending_extraction' AND title = :title
    AND modified_time = :modified_time AND raw_markdown = :raw_markdown
"""


class WorkspaceDB:
    def __init__(self, db_path: str | Path, backup_dir: str | Path = "backups"):
        self.db_path = Path(db_path)
        self.backup_dir = Path(backup_dir)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        if self._needs_task_migration():
            self.create_backup(tag="pre-migration")
        self._init_schema()

    def _needs_task_migration(self) -> bool:
        with self.connect() as conn:
            columns = {r["name"] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
        return bool(columns) and "kind" not in columns

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            # sqlite3's own context manager commits but never closes.
            conn.close()

    def _init_schema(self) -> None:
        with self.connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS sync_state (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    project TEXT NOT NULL DEFAULT 'General',
                    origin TEXT NOT NULL DEFAULT 'other',
                    category TEXT NOT NULL DEFAULT 'action',
                    status TEXT NOT NULL DEFAULT 'open',
                    priority TEXT NOT NULL DEFAULT '',
                    due_date TEXT,
                    requester TEXT,
                    notes TEXT NOT NULL DEFAULT '',
                    outcome TEXT NOT NULL DEFAULT '',
                    sources_json TEXT NOT NULL DEFAULT '[]',
                    evidence_json TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    completed_at TEXT
                );

                CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
                CREATE INDEX IF NOT EXISTS idx_tasks_completed_at ON tasks(completed_at);

                CREATE TABLE IF NOT EXISTS raw_items (
                    source_key TEXT PRIMARY KEY,
                    source_type TEXT NOT NULL,
                    thread_id TEXT,
                    container TEXT,
                    item_timestamp TEXT NOT NULL,
                    modified_token TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    processed INTEGER NOT NULL DEFAULT 0,
                    exported_batch_id TEXT,
                    fetched_at TEXT NOT NULL,
                    queued INTEGER NOT NULL DEFAULT 1
                );

                CREATE INDEX IF NOT EXISTS idx_raw_processed ON raw_items(processed);
                CREATE INDEX IF NOT EXISTS idx_raw_batch ON raw_items(exported_batch_id);
                CREATE INDEX IF NOT EXISTS idx_raw_thread
                    ON raw_items(source_type, thread_id, item_timestamp);

                CREATE TABLE IF NOT EXISTS transcripts (
                    file_id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    modified_time TEXT NOT NULL,
                    raw_markdown TEXT NOT NULL,
                    extracted_yaml TEXT,
                    status TEXT NOT NULL DEFAULT 'pending_extraction',
                    skip_reason TEXT NOT NULL DEFAULT '',
                    exported_batch_id TEXT,
                    calendar_series_id TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_transcripts_status ON transcripts(status);

                CREATE TABLE IF NOT EXISTS batches (
                    id TEXT PRIMARY KEY,
                    aliases_json TEXT NOT NULL,
                    versions_json TEXT NOT NULL,
                    needs_json TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS notes (
                    id TEXT PRIMARY KEY,
                    type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    who TEXT NOT NULL DEFAULT '',
                    due TEXT,
                    link TEXT NOT NULL DEFAULT '',
                    sources_json TEXT NOT NULL DEFAULT '[]',
                    evidence_json TEXT NOT NULL DEFAULT '[]',
                    first_seen TEXT NOT NULL,
                    closed_at TEXT
                );

                CREATE TABLE IF NOT EXISTS meeting_briefs (
                    brief_key TEXT PRIMARY KEY,
                    series_key TEXT NOT NULL DEFAULT '',
                    event_key TEXT NOT NULL DEFAULT '',
                    input_hash TEXT NOT NULL,
                    mode TEXT NOT NULL DEFAULT 'deterministic',
                    brief_json TEXT NOT NULL,
                    generated_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_meeting_briefs_series ON meeting_briefs(series_key);
                CREATE INDEX IF NOT EXISTS idx_meeting_briefs_event ON meeting_briefs(event_key);

                CREATE TABLE IF NOT EXISTS details (
                    ref TEXT PRIMARY KEY,
                    text TEXT NOT NULL,
                    parent TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS pages (
                    path TEXT PRIMARY KEY,
                    content_hash TEXT NOT NULL,
                    lines_json TEXT NOT NULL,
                    rendered_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS patch_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    batch_id TEXT,
                    applied_at TEXT NOT NULL,
                    backup_path TEXT NOT NULL,
                    patch_yaml TEXT NOT NULL,
                    summary_json TEXT NOT NULL
                );
                """
            )
            meeting_progress.install_local_guard(conn)
            conn.execute(
                "INSERT OR IGNORE INTO sync_state(key, value) VALUES ('next_task_seq', '1')"
            )

            tr_cols = {
                r["name"] for r in conn.execute("PRAGMA table_info(transcripts)").fetchall()
            }
            if "skip_reason" not in tr_cols:
                conn.execute(
                    "ALTER TABLE transcripts ADD COLUMN skip_reason TEXT NOT NULL DEFAULT ''"
                )
            if "calendar_series_id" not in tr_cols:
                conn.execute(
                    "ALTER TABLE transcripts ADD COLUMN calendar_series_id TEXT NOT NULL DEFAULT ''"
                )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_transcripts_calendar_series "
                "ON transcripts(calendar_series_id)"
            )

            note_cols = {
                r["name"] for r in conn.execute("PRAGMA table_info(notes)").fetchall()
            }
            if "evidence_json" not in note_cols:
                conn.execute(
                    "ALTER TABLE notes ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '[]'"
                )

            raw_cols = {
                r["name"] for r in conn.execute("PRAGMA table_info(raw_items)").fetchall()
            }
            if "queued" not in raw_cols:
                conn.execute(
                    "ALTER TABLE raw_items ADD COLUMN queued INTEGER NOT NULL DEFAULT 1"
                )

            # Windows are compared as strings, so every timestamp must be UTC.
            for r in conn.execute(
                "SELECT source_key, item_timestamp FROM raw_items "
                "WHERE source_type = 'calendar' AND item_timestamp NOT LIKE '%Z'"
            ).fetchall():
                conn.execute(
                    "UPDATE raw_items SET item_timestamp = ? WHERE source_key = ?",
                    (localtime.utc_stamp(r["item_timestamp"]), r["source_key"]),
                )

            task_cols = {
                r["name"] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()
            }
            if "project" not in task_cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN project TEXT NOT NULL DEFAULT 'General'"
                )
            if "origin" not in task_cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'other'"
                )
            if "category" not in task_cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN category TEXT NOT NULL DEFAULT 'action'"
                )
            if "kind" not in task_cols:
                self._migrate_tasks(conn)
            if "user_priority" not in task_cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN user_priority INTEGER NOT NULL DEFAULT 0"
                )
            if "scope" not in task_cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN scope TEXT NOT NULL DEFAULT 'work'"
                )
            if "repeat_rule" not in task_cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN repeat_rule TEXT NOT NULL DEFAULT ''"
                )
            if "evidence_json" not in task_cols:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '[]'"
                )

    @staticmethod
    def _migrate_tasks(conn: sqlite3.Connection) -> None:
        for column in (
            "kind TEXT NOT NULL DEFAULT 'task'",
            "source_id TEXT",
            "link TEXT NOT NULL DEFAULT ''",
            "refs_json TEXT NOT NULL DEFAULT '[]'",
            "waiting_on_me TEXT NOT NULL DEFAULT ''",
            "impact TEXT NOT NULL DEFAULT 'none'",
            "due_quote TEXT NOT NULL DEFAULT ''",
            "first_seen TEXT NOT NULL DEFAULT ''",
            "last_activity TEXT NOT NULL DEFAULT ''",
            "user_title INTEGER NOT NULL DEFAULT 0",
            "facts_json TEXT NOT NULL DEFAULT '{}'",
            "closed_by TEXT NOT NULL DEFAULT ''",
            "closed_token TEXT NOT NULL DEFAULT ''",
        ):
            conn.execute(f"ALTER TABLE tasks ADD COLUMN {column}")
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_source_id ON tasks(source_id) "
            "WHERE source_id IS NOT NULL"
        )
        conn.execute(
            "UPDATE tasks SET kind = CASE category WHEN 'pr_review' THEN 'review' "
            "WHEN 'qa' THEN 'qa' ELSE 'task' END"
        )
        # Code tracks these from their APIs, so they are never sent to the AI.
        conn.execute(
            "UPDATE raw_items SET processed = 1, queued = 0 "
            "WHERE source_type IN ('calendar', 'github', 'jira')"
        )
        tracked: set[str] = set()
        for row in conn.execute(
            "SELECT id, sources_json, created_at, kind, due_date, notes FROM tasks"
        ).fetchall():
            due = row["due_date"]
            if due and not re.fullmatch(r"\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?", due):
                conn.execute(
                    "UPDATE tasks SET due_date = NULL, notes = ? WHERE id = ?",
                    (f"{row['notes']}\nDue: {due}".strip(), row["id"]),
                )
            # Otherwise the sync would open a second task for the same ticket or PR.
            own = [s for s in json.loads(row["sources_json"] or "[]") if s.startswith(("jira:", "github:"))]
            if len(own) == 1:
                sid = own[0]
                if sid.startswith("github:") and row["kind"] == "review":
                    sid = "review:" + sid.removeprefix("github:")
                if sid not in tracked:
                    tracked.add(sid)
                    ref = sid.split(":", 1)[1]
                    conn.execute(
                        "UPDATE tasks SET source_id = ?, refs_json = ? WHERE id = ?",
                        (sid, json.dumps([ref.lower() if "#" in ref else ref]), row["id"]),
                    )
            times = []
            for src in json.loads(row["sources_json"] or "[]"):
                hit = conn.execute(
                    "SELECT item_timestamp FROM raw_items WHERE source_key = ?", (src,)
                ).fetchone()
                if hit:
                    times.append(hit["item_timestamp"])
            conn.execute(
                "UPDATE tasks SET first_seen = ?, last_activity = ? WHERE id = ?",
                (min(times, default=row["created_at"]), max(times, default=row["created_at"]), row["id"]),
            )

    def create_backup(self, tag: str = "pre-apply") -> Path:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        backup_path = self.backup_dir / f"workspace-{stamp}-{tag}.db"
        n = 1
        while backup_path.exists():
            n += 1
            backup_path = self.backup_dir / f"workspace-{stamp}-{tag}-{n}.db"
        with self.connect() as src, closing(sqlite3.connect(backup_path)) as dst:
            src.backup(dst)
        return backup_path

    def restore_latest_backup(self) -> Path | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT backup_path FROM patch_logs ORDER BY id DESC LIMIT 1"
            ).fetchone()
        if not row:
            return None
        backup_path = Path(row["backup_path"])
        if not backup_path.exists():
            raise FileNotFoundError(f"Backup file not found: {backup_path}")
        with closing(sqlite3.connect(backup_path)) as src, closing(
            sqlite3.connect(self.db_path)
        ) as dst:
            src.backup(dst)
        # The backup may predate the current schema.
        self._init_schema()
        return backup_path

    def get_sync_value(self, key: str, default: str | None = None) -> str | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT value FROM sync_state WHERE key = ?", (key,)
            ).fetchone()
            return row["value"] if row else default

    def set_sync_value(self, key: str, value: str) -> None:
        with self.connect() as conn:
            conn.execute(
                "INSERT INTO sync_state(key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )

    def allocate_task_id(self, conn: sqlite3.Connection) -> str:
        row = conn.execute(
            "SELECT value FROM sync_state WHERE key = 'next_task_seq'"
        ).fetchone()
        seq = int(row["value"]) if row else 1
        conn.execute(
            "INSERT INTO sync_state(key, value) VALUES ('next_task_seq', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(seq + 1),),
        )
        return f"T-{seq:03d}"

    def get_existing_source_keys(self, source_type: str) -> set[str]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT source_key FROM raw_items WHERE source_type = ?",
                (source_type,),
            ).fetchall()
        return {r["source_key"] for r in rows}

    def get_raw_item_payload(self, source_key: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT payload_json FROM raw_items WHERE source_key = ?",
                (source_key,),
            ).fetchone()
        return json.loads(row["payload_json"]) if row else None

    def get_calendar_payloads(self) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM raw_items WHERE source_type = 'calendar'"
            ).fetchall()
        return [json.loads(r["payload_json"]) for r in rows]

    def has_thread(self, source_type: str, thread_id: str) -> bool:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT 1 FROM raw_items WHERE source_type = ? AND thread_id = ? LIMIT 1",
                (source_type, thread_id),
            ).fetchone()
        return row is not None

    def list_chat_containers(self) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT container, MIN(source_key) AS sample_key, COUNT(*) AS msg_count, MAX(item_timestamp) AS last_seen
                FROM raw_items
                WHERE source_type = 'chat'
                GROUP BY container
                ORDER BY msg_count DESC
                """
            ).fetchall()
        return [dict(r) for r in rows]

    def insert_context_only_raw_item(
        self,
        *,
        source_key: str,
        source_type: str,
        thread_id: str | None,
        container: str | None,
        item_timestamp: str,
        modified_token: str,
        payload: dict[str, Any],
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """
                INSERT OR IGNORE INTO raw_items (
                    source_key, source_type, thread_id, container,
                    item_timestamp, modified_token, payload_json,
                    processed, exported_batch_id, fetched_at, queued
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, 0)
                """,
                (
                    source_key,
                    source_type,
                    thread_id,
                    container,
                    item_timestamp,
                    modified_token,
                    json.dumps(payload, ensure_ascii=False),
                    utc_now_iso(),
                ),
            )

    def upsert_raw_item(
        self,
        *,
        source_key: str,
        source_type: str,
        item_timestamp: str,
        modified_token: str,
        payload: dict[str, Any],
        thread_id: str | None = None,
        container: str | None = None,
        mark_unprocessed: bool = True,
    ) -> str:
        now = utc_now_iso()
        payload_json = json.dumps(payload, ensure_ascii=False)

        with self.connect() as conn:
            existing = conn.execute(
                "SELECT modified_token FROM raw_items WHERE source_key = ?",
                (source_key,),
            ).fetchone()

            if existing is None:
                conn.execute(
                    """
                    INSERT INTO raw_items (
                        source_key, source_type, thread_id, container,
                        item_timestamp, modified_token, payload_json,
                        processed, exported_batch_id, fetched_at, queued
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
                    """,
                    (
                        source_key,
                        source_type,
                        thread_id,
                        container,
                        item_timestamp,
                        modified_token,
                        payload_json,
                        0 if mark_unprocessed else 1,
                        now,
                        1 if mark_unprocessed else 0,
                    ),
                )
                return "inserted"

            if existing["modified_token"] == modified_token:
                return "unchanged"

            conn.execute(
                """
                UPDATE raw_items
                SET thread_id = ?, container = ?, item_timestamp = ?,
                    modified_token = ?, payload_json = ?,
                    processed = CASE WHEN ? THEN 0 ELSE processed END,
                    exported_batch_id = CASE WHEN ? THEN NULL ELSE exported_batch_id END,
                    queued = MAX(queued, ?), fetched_at = ?
                WHERE source_key = ?
                """,
                (
                    thread_id,
                    container,
                    item_timestamp,
                    modified_token,
                    payload_json,
                    int(mark_unprocessed),
                    int(mark_unprocessed),
                    int(mark_unprocessed),
                    now,
                    source_key,
                ),
            )
            return "updated"

    def get_transcript_modified_time(self, file_id: str) -> str | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT modified_time FROM transcripts WHERE file_id = ?", (file_id,)
            ).fetchone()
        return row["modified_time"] if row else None

    def upsert_transcript(
        self,
        file_id: str,
        title: str,
        modified_time: str,
        raw_markdown: str,
        *,
        initial_status: str = "pending_extraction",
        skip_reason: str = "",
    ) -> str:
        now = utc_now_iso()
        with self.connect() as conn:
            existing = conn.execute(
                "SELECT modified_time FROM transcripts WHERE file_id = ?",
                (file_id,),
            ).fetchone()

            if existing is None:
                conn.execute(
                    """
                    INSERT INTO transcripts (
                        file_id, title, modified_time, raw_markdown,
                        extracted_yaml, status, skip_reason, exported_batch_id, updated_at
                    ) VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?)
                    """,
                    (
                        file_id,
                        title,
                        modified_time,
                        raw_markdown,
                        initial_status,
                        skip_reason,
                        now,
                    ),
                )
                return "inserted"

            if existing["modified_time"] == modified_time:
                return "unchanged"

            conn.execute(
                """
                UPDATE transcripts
                SET title = ?, modified_time = ?, raw_markdown = ?,
                    extracted_yaml = NULL, status = ?, skip_reason = ?,
                    exported_batch_id = NULL, updated_at = ?
                WHERE file_id = ?
                """,
                (
                    title,
                    modified_time,
                    raw_markdown,
                    initial_status,
                    skip_reason,
                    now,
                    file_id,
                ),
            )
            conn.execute("DELETE FROM sync_state WHERE key = ?", (_parts_key(file_id),))
            return "updated"

    def get_transcript_by_id(self, file_id: str) -> dict[str, Any] | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT * FROM transcripts WHERE file_id = ?", (file_id,)
            ).fetchone()
        return dict(row) if row else None

    def get_pending_transcripts(
        self,
        *,
        from_iso: str | None = None,
        to_iso: str | None = None,
    ) -> list[dict[str, Any]]:
        clauses = ["status = 'pending_extraction'"]
        params: list[Any] = []
        if from_iso:
            clauses.append("modified_time >= ?")
            params.append(from_iso)
        if to_iso:
            clauses.append("modified_time < ?")
            params.append(to_iso)

        with self.connect() as conn:
            rows = conn.execute(
                f"""
                SELECT file_id, title, modified_time, raw_markdown, skip_reason
                FROM transcripts
                LEFT JOIN sync_state ON key = 'transcript_parts:' || file_id
                WHERE {' AND '.join(clauses)}
                -- Schedule normal work first, then oldest overflow attempt. This
                -- marker only orders rows; extraction checks the actual identity.
                ORDER BY CASE
                    WHEN substr(value, 1, 1) IS NOT '{{' OR NOT json_valid(value) THEN 0
                    WHEN json_type(value, '$.overflow') = 'integer' AND json_type(value, '$.checkpoint') = 'array'
                    THEN MAX(0, json_extract(value, '$.overflow'))
                    ELSE 0 END, modified_time ASC
                """,
                params,
            ).fetchall()
        return [dict(r) for r in rows]

    def get_auto_skipped_transcripts(self, limit: int = 20) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT file_id, title, modified_time, skip_reason
                FROM transcripts
                WHERE status = 'auto_skipped'
                ORDER BY modified_time DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
        return [dict(r) for r in rows]

    def mark_transcript_skipped(
        self, file_id: str, reason: str = "Manually skipped"
    ) -> bool:
        with self.connect() as conn:
            cur = conn.execute(
                """
                UPDATE transcripts
                SET status = 'skipped', skip_reason = ?, updated_at = ?
                WHERE file_id = ?
                """,
                (reason, utc_now_iso(), file_id),
            )
            conn.execute("DELETE FROM sync_state WHERE key = ?", (_parts_key(file_id),))
        return cur.rowcount > 0

    def auto_skip_transcript(self, source: dict[str, Any], reason: str) -> bool:
        with self.connect() as conn:
            cur = conn.execute(
                f"""UPDATE transcripts SET status = 'auto_skipped', skip_reason = :reason, updated_at = :now
                    WHERE {_PENDING_SOURCE}""",
                {**source, "reason": reason, "now": utc_now_iso()},
            )
            if not cur.rowcount:
                return False
            conn.execute("DELETE FROM sync_state WHERE key = ?", (_parts_key(source["file_id"]),))
            return True

    def get_transcript_parts(self, file_id: str) -> str | None:
        return self.get_sync_value(_parts_key(file_id))

    def save_transcript_parts(self, source: dict[str, Any], value: str) -> bool:
        with self.connect() as conn:
            cur = conn.execute(
                f"""INSERT INTO sync_state(key, value)
                    SELECT :key, :value FROM transcripts WHERE {_PENDING_SOURCE}
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value""",
                {**source, "key": _parts_key(source["file_id"]), "value": value},
            )
            return cur.rowcount > 0

    def save_transcript_extraction(
        self, file_id: str, extracted_yaml: str, *, source: dict[str, Any] | None = None
    ) -> bool:
        now = utc_now_iso()
        with self.connect() as conn:
            # An automatic reply can arrive after a skip, new revision or manual extraction.
            where = _PENDING_SOURCE if source is not None else (
                "file_id = :file_id AND (extracted_yaml IS NOT :yaml OR status NOT IN ('extracted', 'bundled', :partial))"
            )
            cur = conn.execute(
                f"""
                UPDATE transcripts
                SET extracted_yaml = :yaml, status = 'extracted', skip_reason = '',
                    exported_batch_id = NULL, updated_at = :now
                WHERE {where}
                """,
                {**(source or {}), "file_id": file_id, "yaml": extracted_yaml,
                 "now": now, "partial": meeting_progress.PARTIAL},
            )
            if not cur.rowcount and source is not None:
                return False
            # Saving identical extracted bytes is not a new version or an explicit rebuild.
            if not cur.rowcount and not conn.execute("SELECT 1 FROM transcripts WHERE file_id = ?", (file_id,)).fetchone():
                raise KeyError(f"Transcript file_id not found: {file_id}")
            conn.execute("DELETE FROM sync_state WHERE key = ?", (_parts_key(file_id),))
            return True

    def get_active_tasks(self) -> list[dict[str, Any]]:
        placeholders = ",".join("?" for _ in ACTIVE_STATUSES)
        with self.connect() as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM tasks
                WHERE status IN ({placeholders})
                ORDER BY
                    CASE priority
                        WHEN 'urgent' THEN 1
                        WHEN 'high' THEN 2
                        WHEN 'medium' THEN 3
                        ELSE 4
                    END,
                    COALESCE(due_date, '9999-12-31') ASC,
                    id ASC
                """,
                ACTIVE_STATUSES,
            ).fetchall()
        return [self._row_to_task(r) for r in rows]

    def get_completed_tasks_window(self, days: int = 30) -> list[dict[str, Any]]:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        placeholders = ",".join("?" for _ in CLOSED_STATUSES)
        with self.connect() as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM tasks
                WHERE status IN ({placeholders})
                  AND COALESCE(completed_at, updated_at) >= ?
                ORDER BY COALESCE(completed_at, updated_at) DESC, id DESC
                """,
                (*CLOSED_STATUSES, cutoff),
            ).fetchall()
        return [self._row_to_task(r) for r in rows]

    def get_task_status_map(self) -> dict[str, str]:
        with self.connect() as conn:
            rows = conn.execute("SELECT id, status FROM tasks").fetchall()
        return {r["id"]: r["status"] for r in rows}

    def get_tasks(self, where: str = "1=1", params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(f"SELECT * FROM tasks WHERE {where}", params).fetchall()
        return [self._row_to_task(r) for r in rows]

    def get_source_to_task_map(self) -> dict[str, list[str]]:
        mapping: dict[str, list[str]] = {}
        for t in self.get_tasks():
            for src in t["sources"]:
                mapping.setdefault(src, []).append(t["id"])
        return mapping

    def get_raw_items(self, *source_types: str) -> list[dict[str, Any]]:
        marks = ",".join("?" for _ in source_types)
        current = ""
        if "calendar" in source_types:
            # Keep prior rows as evidence, not as current RSVP, schedule or prompt input.
            current = """AND (source_type <> 'calendar' OR instr(source_key, COALESCE(
                (SELECT 'calendar@' || value || ':' FROM sync_state WHERE key = 'calendar_epoch'),
                '')) = 1) """
        with self.connect() as conn:
            rows = conn.execute(
                f"SELECT * FROM raw_items WHERE source_type IN ({marks}) {current}"
                "ORDER BY item_timestamp, source_key",
                source_types,
            ).fetchall()
        return [{**dict(r), "payload": json.loads(r["payload_json"])} for r in rows]

    def allocate_note_id(self, conn: sqlite3.Connection, prefix: str) -> str:
        key = f"next_note_seq_{prefix}"
        row = conn.execute("SELECT value FROM sync_state WHERE key = ?", (key,)).fetchone()
        seq = int(row["value"]) if row else 1
        conn.execute(
            "INSERT INTO sync_state(key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, str(seq + 1)),
        )
        return f"{prefix}-{seq:03d}"

    @staticmethod
    def log_undo_point(
        conn: sqlite3.Connection, name: str, backup_path: Path, summary: dict[str, Any]
    ) -> None:
        # `undo` restores the backup named by the newest patch_logs row.
        conn.execute(
            "INSERT INTO patch_logs (batch_id, applied_at, backup_path, patch_yaml, summary_json) "
            "VALUES (?, ?, ?, '', ?)",
            (name, utc_now_iso(), str(backup_path), json.dumps(summary)),
        )

    def is_batch_applied(self, batch_id: str) -> bool:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT 1 FROM patch_logs WHERE batch_id = ? LIMIT 1", (batch_id,)
            ).fetchone()
        return row is not None

    def close_tasks(
        self,
        task_ids: list[str] | None = None,
        *,
        all_suggested: bool = False,
        status: str = "completed",
        outcome: str = "Confirmed via CLI",
    ) -> tuple[list[str], Path]:
        if status not in CLOSED_STATUSES:
            raise ValueError(f"Close status must be one of {CLOSED_STATUSES}")
        backup_path = self.create_backup(tag="pre-close")
        now = utc_now_iso()

        with self.connect() as conn:
            if all_suggested:
                rows = conn.execute(
                    "SELECT id FROM tasks WHERE status = 'suggested_done' ORDER BY id ASC"
                ).fetchall()
                targets = [r["id"] for r in rows]
            else:
                targets = [t.strip().upper() for t in (task_ids or []) if t.strip()]

            closed: list[str] = []
            for tid in targets:
                cur = conn.execute(
                    """
                    UPDATE tasks
                    SET status = ?, outcome = CASE WHEN outcome = '' THEN ? ELSE outcome END,
                        updated_at = ?, completed_at = ?, closed_by = 'me',
                        closed_token = COALESCE(json_extract(facts_json, '$.token'), '')
                    WHERE id = ? AND status NOT IN ('completed', 'cancelled')
                    """,
                    (status, outcome, now, now, tid),
                )
                if cur.rowcount > 0:
                    closed.append(tid)
            if closed:
                self.log_undo_point(conn, "close", backup_path, {"closed": len(closed)})
        return closed, backup_path

    def reset_tasks_for_rebuild(
        self,
        *,
        resolve_chat_role: Callable[[str, str], str | None],
    ) -> dict[str, Any]:
        """
        Backs up DB, clears tasks, restores bundled transcripts back to 'extracted'
        (keeping ALL extracted YAML intact!), re-tags Chat messages with the new
        channel roles, and excludes non-allowlisted Chat spaces from rebuild.
        """
        backup_path = self.create_backup(tag="pre-reset-tasks")
        chat_kept = 0
        chat_excluded = 0

        with self.connect() as conn:
            self.log_undo_point(conn, "reset-tasks", backup_path, {})
            # Preserve personal tasks when rebuilding work tasks from synced messages/transcripts.
            conn.execute("DELETE FROM tasks WHERE COALESCE(scope, 'work') != 'personal'")
            conn.execute("DELETE FROM notes")
            conn.execute("DELETE FROM pages")
            conn.execute("DELETE FROM meeting_briefs")
            remaining_ids = [r["id"] for r in conn.execute("SELECT id FROM tasks").fetchall()]
            max_seq = 0
            for tid in remaining_ids:
                m = re.match(r"^T-(\d+)$", str(tid))
                if m:
                    max_seq = max(max_seq, int(m.group(1)))
            next_seq = str(max_seq + 1)
            conn.execute(
                "INSERT INTO sync_state(key, value) VALUES ('next_task_seq', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (next_seq,),
            )
            tr_cur = conn.execute(
                "UPDATE transcripts SET status = 'extracted', exported_batch_id = NULL "
                "WHERE status IN ('bundled', ?)", (meeting_progress.PARTIAL,),
            )
            non_chat_cur = conn.execute(
                "UPDATE raw_items SET processed = 0, exported_batch_id = NULL "
                "WHERE source_type != 'chat' AND queued = 1"
            )

            chat_rows = conn.execute(
                "SELECT source_key, container, payload_json FROM raw_items "
                "WHERE source_type = 'chat' AND queued = 1"
            ).fetchall()
            for row in chat_rows:
                role = resolve_chat_role(row["container"] or "", row["source_key"])
                if role is not None:
                    payload = json.loads(row["payload_json"])
                    payload["channel_role"] = role
                    conn.execute(
                        "UPDATE raw_items SET payload_json = ?, processed = 0, "
                        "exported_batch_id = NULL WHERE source_key = ?",
                        (json.dumps(payload, ensure_ascii=False), row["source_key"]),
                    )
                    chat_kept += 1
                else:
                    conn.execute(
                        "UPDATE raw_items SET processed = 1, exported_batch_id = NULL "
                        "WHERE source_key = ?",
                        (row["source_key"],),
                    )
                    chat_excluded += 1

        return {
            "backup_path": str(backup_path),
            "transcripts_restored": tr_cur.rowcount,
            "non_chat_requeued": non_chat_cur.rowcount,
            "chat_kept_for_rebuild": chat_kept,
            "chat_excluded_by_allowlist": chat_excluded,
        }

    def get_status_summary(self) -> dict[str, Any]:
        with self.connect() as conn:
            active_cnt = conn.execute(
                f"SELECT COUNT(*) FROM tasks WHERE status IN ({','.join('?' for _ in ACTIVE_STATUSES)})",
                ACTIVE_STATUSES,
            ).fetchone()[0]
            closed_cnt = conn.execute(
                f"SELECT COUNT(*) FROM tasks WHERE status IN ({','.join('?' for _ in CLOSED_STATUSES)})",
                CLOSED_STATUSES,
            ).fetchone()[0]
            by_proj = conn.execute(
                f"SELECT project, COUNT(*) AS cnt FROM tasks "
                f"WHERE status IN ({','.join('?' for _ in ACTIVE_STATUSES)}) GROUP BY project",
                ACTIVE_STATUSES,
            ).fetchall()
            unprocessed_raw = conn.execute(
                "SELECT source_type, COUNT(*) AS cnt FROM raw_items "
                "WHERE processed = 0 GROUP BY source_type"
            ).fetchall()
            tr_counts = conn.execute(
                "SELECT status, COUNT(*) AS cnt FROM transcripts GROUP BY status"
            ).fetchall()
            last_patch = conn.execute(
                "SELECT batch_id, applied_at, summary_json FROM patch_logs "
                "ORDER BY id DESC LIMIT 1"
            ).fetchone()

        return {
            "active_tasks": active_cnt,
            "active_by_project": {r["project"]: r["cnt"] for r in by_proj},
            "closed_tasks_total": closed_cnt,
            "unprocessed_raw": {r["source_type"]: r["cnt"] for r in unprocessed_raw},
            "transcripts_by_status": {r["status"]: r["cnt"] for r in tr_counts},
            "latest_batch_id": self.get_sync_value("latest_batch_id"),
            "last_patch": dict(last_patch) if last_patch else None,
        }

    @staticmethod
    def _row_to_task(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "title": row["title"],
            "project": row["project"],
            "origin": row["origin"],
            "category": row["category"],
            "status": row["status"],
            "priority": row["priority"] or "",
            "user_priority": bool(row["user_priority"]) if "user_priority" in row.keys() else False,
            "scope": (row["scope"] or "work") if "scope" in row.keys() else "work",
            "repeat_rule": (row["repeat_rule"] or "") if "repeat_rule" in row.keys() else "",
            "due_date": row["due_date"],
            "requester": row["requester"],
            "notes": row["notes"],
            "outcome": row["outcome"],
            "sources": json.loads(row["sources_json"] or "[]"),
            "evidence": json.loads(row["evidence_json"] or "[]") if "evidence_json" in row.keys() else [],
            "kind": row["kind"],
            "source_id": row["source_id"],
            "link": row["link"],
            "refs": json.loads(row["refs_json"] or "[]"),
            "waiting_on_me": row["waiting_on_me"],
            "impact": row["impact"],
            "due_quote": row["due_quote"],
            "first_seen": row["first_seen"],
            "last_activity": row["last_activity"],
            "user_title": bool(row["user_title"]),
            "facts": json.loads(row["facts_json"] or "{}"),
            "closed_by": row["closed_by"],
            "closed_token": row["closed_token"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "completed_at": row["completed_at"],
        }
