from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from core import localtime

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


class WorkspaceDB:
    def __init__(self, db_path: str | Path, backup_dir: str | Path = "backups"):
        self.db_path = Path(db_path)
        self.backup_dir = Path(backup_dir)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON;")
        return conn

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
                    priority TEXT NOT NULL DEFAULT 'medium',
                    due_date TEXT,
                    requester TEXT,
                    notes TEXT NOT NULL DEFAULT '',
                    outcome TEXT NOT NULL DEFAULT '',
                    sources_json TEXT NOT NULL DEFAULT '[]',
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
                    updated_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_transcripts_status ON transcripts(status);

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

    def create_backup(self, tag: str = "pre-apply") -> Path:
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        backup_path = self.backup_dir / f"workspace-{stamp}-{tag}.db"
        with self.connect() as src, sqlite3.connect(backup_path) as dst:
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
        with sqlite3.connect(backup_path) as src, sqlite3.connect(self.db_path) as dst:
            src.backup(dst)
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

    def get_thread_context(
        self,
        source_type: str,
        thread_id: str,
        exclude_keys: set[str],
        limit: int = 3,
    ) -> list[dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT source_key, item_timestamp, payload_json
                FROM raw_items
                WHERE source_type = ? AND thread_id = ?
                ORDER BY item_timestamp ASC
                """,
                (source_type, thread_id),
            ).fetchall()

        prior = [r for r in rows if r["source_key"] not in exclude_keys]
        if not prior:
            return []

        selected = [prior[0]]
        if len(prior) > 1 and limit > 1:
            for item in prior[-(limit - 1) :]:
                if item["source_key"] != selected[0]["source_key"]:
                    selected.append(item)

        return [
            {
                "source_key": r["source_key"],
                "timestamp": r["item_timestamp"],
                **json.loads(r["payload_json"]),
            }
            for r in selected
        ]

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
                WHERE {' AND '.join(clauses)}
                ORDER BY modified_time ASC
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
        return cur.rowcount > 0

    def save_transcript_extraction(self, file_id: str, extracted_yaml: str) -> None:
        now = utc_now_iso()
        with self.connect() as conn:
            cur = conn.execute(
                """
                UPDATE transcripts
                SET extracted_yaml = ?, status = 'extracted', skip_reason = '',
                    exported_batch_id = NULL, updated_at = ?
                WHERE file_id = ?
                """,
                (extracted_yaml, now, file_id),
            )
            if cur.rowcount == 0:
                raise KeyError(f"Transcript file_id not found: {file_id}")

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

    def get_recent_source_to_task_map(self, days: int = 30) -> dict[str, list[str]]:
        mapping: dict[str, list[str]] = {}
        tasks = self.get_active_tasks() + self.get_completed_tasks_window(days=days)
        for t in tasks:
            for src in t["sources"]:
                mapping.setdefault(src, []).append(t["id"])
        return mapping

    @staticmethod
    def _log_undo_point(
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
                        updated_at = ?, completed_at = ?
                    WHERE id = ?
                    """,
                    (status, outcome, now, now, tid),
                )
                if cur.rowcount > 0:
                    closed.append(tid)
            if closed:
                self._log_undo_point(conn, "close", backup_path, {"closed": len(closed)})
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
            self._log_undo_point(conn, "reset-tasks", backup_path, {})
            conn.execute("DELETE FROM tasks")
            conn.execute(
                "INSERT INTO sync_state(key, value) VALUES ('next_task_seq', '1') "
                "ON CONFLICT(key) DO UPDATE SET value = '1'"
            )
            tr_cur = conn.execute(
                "UPDATE transcripts SET status = 'extracted', exported_batch_id = NULL "
                "WHERE status = 'bundled'"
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

    def prepare_export_batch(
        self,
        *,
        from_iso: str | None = None,
        to_iso: str | None = None,
    ) -> tuple[str, list[dict[str, Any]], list[dict[str, Any]]]:
        batch_id = "B-" + datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")

        raw_clauses = ["processed = 0"]
        raw_params: list[Any] = []
        tr_clauses = ["status = 'extracted'"]
        tr_params: list[Any] = []

        if from_iso:
            raw_clauses.append("item_timestamp >= ?")
            raw_params.append(from_iso)
            tr_clauses.append("modified_time >= ?")
            tr_params.append(from_iso)
        if to_iso:
            raw_clauses.append("item_timestamp < ?")
            raw_params.append(to_iso)
            tr_clauses.append("modified_time < ?")
            tr_params.append(to_iso)

        with self.connect() as conn:
            raw_rows = conn.execute(
                f"SELECT * FROM raw_items WHERE {' AND '.join(raw_clauses)} "
                "ORDER BY item_timestamp ASC",
                raw_params,
            ).fetchall()

            raw_keys = [r["source_key"] for r in raw_rows]
            if raw_keys:
                placeholders = ",".join("?" for _ in raw_keys)
                conn.execute(
                    f"UPDATE raw_items SET exported_batch_id = ? "
                    f"WHERE source_key IN ({placeholders})",
                    (batch_id, *raw_keys),
                )

            tr_rows = conn.execute(
                f"""
                SELECT file_id, title, modified_time, extracted_yaml
                FROM transcripts
                WHERE {' AND '.join(tr_clauses)}
                ORDER BY modified_time ASC
                """,
                tr_params,
            ).fetchall()

            tr_ids = [r["file_id"] for r in tr_rows]
            if tr_ids:
                placeholders = ",".join("?" for _ in tr_ids)
                conn.execute(
                    f"UPDATE transcripts SET exported_batch_id = ? "
                    f"WHERE file_id IN ({placeholders})",
                    (batch_id, *tr_ids),
                )

            conn.execute(
                "INSERT INTO sync_state(key, value) VALUES ('latest_batch_id', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (batch_id,),
            )

        raw_items = [
            {
                "source_key": r["source_key"],
                "source_type": r["source_type"],
                "thread_id": r["thread_id"],
                "container": r["container"],
                "timestamp": r["item_timestamp"],
                "payload": json.loads(r["payload_json"]),
            }
            for r in raw_rows
        ]
        extracted_transcripts = [dict(r) for r in tr_rows]
        return batch_id, raw_items, extracted_transcripts

    def get_batch_source_keys(self, batch_id: str) -> set[str]:
        with self.connect() as conn:
            raw_rows = conn.execute(
                "SELECT source_key FROM raw_items "
                "WHERE exported_batch_id = ? AND processed = 0",
                (batch_id,),
            ).fetchall()
            tr_rows = conn.execute(
                "SELECT file_id FROM transcripts "
                "WHERE exported_batch_id = ? AND status = 'extracted'",
                (batch_id,),
            ).fetchall()
        keys = {r["source_key"] for r in raw_rows}
        keys.update(f"transcript:{r['file_id']}" for r in tr_rows)
        return keys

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
            "priority": row["priority"],
            "due_date": row["due_date"],
            "requester": row["requester"],
            "notes": row["notes"],
            "outcome": row["outcome"],
            "sources": json.loads(row["sources_json"] or "[]"),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "completed_at": row["completed_at"],
        }
