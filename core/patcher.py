from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any

import yaml

from core import localtime
from core.db import (
    CLOSED_STATUSES,
    VALID_CATEGORIES,
    VALID_ORIGINS,
    VALID_PRIORITIES,
    VALID_STATUSES,
    WorkspaceDB,
    utc_now_iso,
)

ALLOWED_PATCH_KEYS = {
    "batch_id",
    "add_tasks",
    "update_tasks",
    "complete_tasks",
    "audit_ignored",
}

TRANSCRIPT_KEYS = {
    "file_id",
    "meeting_title",
    "meeting_date",
    "summary",
    "decisions",
    "my_action_items",
    "waiting_on_others",
    "open_questions",
}


class PatchValidationError(Exception):
    """Raised when a patch fails strict structural or safety checks."""


@dataclass
class PatchReport:
    batch_id: str | None
    added: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    reopened: list[str] = field(default_factory=list)
    completed: list[str] = field(default_factory=list)
    ignored_count: int = 0
    processed_raw_count: int = 0
    processed_transcript_count: int = 0
    warnings: list[str] = field(default_factory=list)
    backup_path: str | None = None


def _normalize_origin(raw: Any, sources: list[str]) -> str:
    val = str(raw or "").strip().lower().replace(" ", "_").replace("-", "_")
    aliases = {
        "meeting_notes": "meeting",
        "transcript": "meeting",
        "dm": "chat_dm",
        "direct_message": "chat_dm",
        "group": "chat_group",
        "group_chat": "chat_group",
        "chat": "chat_channel",
        "channel": "chat_channel",
        "gmail": "email",
        "github_pr": "github",
        "pull_request": "github",
        "jira_issue": "jira",
    }
    val = aliases.get(val, val)
    if val in VALID_ORIGINS:
        return val
    for s in sources:
        if s.startswith("transcript:"):
            return "meeting"
        if s.startswith("gmail:"):
            return "email"
        if s.startswith("calendar:"):
            return "calendar"
        if s.startswith("github:"):
            return "github"
        if s.startswith("jira:"):
            return "jira"
        if s.startswith("chat:"):
            return "chat_channel"
    return "other"


def _normalize_category(raw: Any) -> str:
    val = str(raw or "action").strip().lower().replace(" ", "_").replace("-", "_")
    aliases = {
        "pr": "pr_review",
        "pull_request": "pr_review",
        "code_review": "pr_review",
        "review": "pr_review",
        "req": "requirement",
        "spec": "requirement",
        "deliverable": "requirement",
        "hr": "admin",
    }
    val = aliases.get(val, val)
    return val if val in VALID_CATEGORIES else "action"


def extract_yaml_block(
    raw_text: str,
    prefer_keys: tuple[str, ...] = ("batch_id",),
    allowed_top_keys: set[str] | None = None,
) -> str:
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n")

    fenced = re.findall(r"```[^\n]*\n(.*?)```", text, flags=re.DOTALL)
    if fenced:
        for block in reversed(fenced):
            if any(
                re.search(rf"^{re.escape(k)}\s*:", block, flags=re.MULTILINE)
                for k in prefer_keys
            ):
                return block.strip()

    lines = text.splitlines()
    start_idx: int | None = None
    for idx, line in enumerate(lines):
        if any(re.match(rf"^{re.escape(k)}\s*:", line) for k in prefer_keys):
            start_idx = idx
            break

    if start_idx is not None:
        collected: list[str] = []
        top_keys = allowed_top_keys or set(prefer_keys)
        for line in lines[start_idx:]:
            stripped = line.strip()
            if not stripped:
                collected.append(line)
                continue
            if (
                line[0] in (" ", "\t")
                or stripped.startswith("#")
                or stripped.startswith("- ")
                or stripped == "-"
            ):
                collected.append(line)
                continue
            m = re.match(r"^([a-zA-Z_][a-zA-Z0-9_]*)\s*:", line)
            if m and m.group(1) in top_keys:
                collected.append(line)
                continue
            break
        return "\n".join(collected).strip()

    return text.strip()


def _as_list(value: Any, field_name: str) -> list[Any]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise PatchValidationError(f"Field '{field_name}' must be a list.")
    return value


def _as_str_list(value: Any, field_name: str) -> list[str]:
    items = _as_list(value, field_name)
    return [str(x).strip() for x in items if str(x).strip()]


def _merge_sources(existing: list[str], additions: list[str]) -> list[str]:
    merged = list(existing)
    seen = set(existing)
    for src in additions:
        if src not in seen:
            merged.append(src)
            seen.add(src)
    return merged


def _append_note(existing: str, addition: str | None) -> str:
    if not addition or not str(addition).strip():
        return existing
    stamp = localtime.today()
    line = f"[{stamp}] {str(addition).strip()}"
    return f"{existing}\n{line}".strip() if existing else line


def parse_and_validate_patch(
    db: WorkspaceDB,
    raw_text: str,
    *,
    allow_unaccounted: bool = False,
    allow_duplicate_sources: bool = False,
    completed_history_days: int = 30,
) -> tuple[dict[str, Any], list[str], str]:
    clean_yaml = extract_yaml_block(
        raw_text,
        prefer_keys=("batch_id", "add_tasks", "update_tasks", "audit_ignored"),
        allowed_top_keys=ALLOWED_PATCH_KEYS,
    )
    try:
        data = yaml.safe_load(clean_yaml)
    except yaml.YAMLError as exc:
        raise PatchValidationError(f"Invalid YAML syntax:\n{exc}") from exc

    if not isinstance(data, dict):
        preview = clean_yaml[:200].replace("\n", "\\n")
        raise PatchValidationError(
            f"Patch YAML root must be a mapping/object (got {type(data).__name__}).\n"
            f"Clipboard/input preview: {preview!r}"
        )

    unknown_keys = set(data.keys()) - ALLOWED_PATCH_KEYS
    if unknown_keys:
        raise PatchValidationError(
            f"Unexpected top-level keys in patch: {sorted(unknown_keys)}"
        )

    batch_id = str(data["batch_id"]).strip() if data.get("batch_id") is not None else None
    add_tasks = _as_list(data.get("add_tasks"), "add_tasks")
    update_tasks = _as_list(data.get("update_tasks"), "update_tasks")
    complete_tasks = _as_list(data.get("complete_tasks"), "complete_tasks")
    audit_ignored = _as_list(data.get("audit_ignored"), "audit_ignored")

    task_status_map = db.get_task_status_map()
    source_to_tasks = db.get_recent_source_to_task_map(days=completed_history_days)
    warnings: list[str] = []
    accounted_sources: set[str] = set()

    for idx, item in enumerate(add_tasks, start=1):
        if not isinstance(item, dict):
            raise PatchValidationError(f"add_tasks[{idx}] must be an object.")
        if not str(item.get("title", "")).strip():
            raise PatchValidationError(f"add_tasks[{idx}] is missing a 'title'.")
        status = str(item.get("status", "open")).strip()
        if status not in VALID_STATUSES:
            raise PatchValidationError(f"add_tasks[{idx}] has invalid status '{status}'.")
        priority = str(item.get("priority", "medium")).strip()
        if priority not in VALID_PRIORITIES:
            raise PatchValidationError(f"add_tasks[{idx}] has invalid priority '{priority}'.")
        sources = _as_str_list(item.get("sources"), f"add_tasks[{idx}].sources")
        accounted_sources.update(sources)

        for src in sources:
            if src in source_to_tasks:
                msg = (
                    f"Possible duplicate: add_tasks[{idx}] ('{item['title']}') "
                    f"references source '{src}' already linked to task(s) {source_to_tasks[src]}."
                )
                if not allow_duplicate_sources:
                    raise PatchValidationError(
                        msg + " Update/reopen the existing task instead, or pass --force-dup."
                    )
                warnings.append(msg)

    for idx, item in enumerate(update_tasks, start=1):
        if not isinstance(item, dict):
            raise PatchValidationError(f"update_tasks[{idx}] must be an object.")
        tid = str(item.get("id", "")).strip()
        if tid not in task_status_map:
            raise PatchValidationError(f"update_tasks[{idx}] references unknown task ID '{tid}'.")
        if "status" in item and item["status"] is not None:
            if str(item["status"]).strip() not in VALID_STATUSES:
                raise PatchValidationError(
                    f"update_tasks[{idx}] ({tid}) has invalid status '{item['status']}'."
                )
        if "priority" in item and item["priority"] is not None:
            if str(item["priority"]).strip() not in VALID_PRIORITIES:
                raise PatchValidationError(
                    f"update_tasks[{idx}] ({tid}) has invalid priority '{item['priority']}'."
                )
        accounted_sources.update(
            _as_str_list(item.get("add_sources"), f"update_tasks[{idx}].add_sources")
        )

    for idx, item in enumerate(complete_tasks, start=1):
        if not isinstance(item, dict):
            raise PatchValidationError(f"complete_tasks[{idx}] must be an object.")
        tid = str(item.get("id", "")).strip()
        if tid not in task_status_map:
            raise PatchValidationError(
                f"complete_tasks[{idx}] references unknown task ID '{tid}'."
            )
        accounted_sources.update(
            _as_str_list(item.get("add_sources"), f"complete_tasks[{idx}].add_sources")
        )

    for idx, item in enumerate(audit_ignored, start=1):
        if not isinstance(item, dict):
            raise PatchValidationError(f"audit_ignored[{idx}] must be an object.")
        src = str(item.get("source", "")).strip()
        if not src:
            raise PatchValidationError(f"audit_ignored[{idx}] is missing 'source'.")
        accounted_sources.add(src)

    if not batch_id and not allow_unaccounted:
        raise PatchValidationError(
            "Patch is missing 'batch_id', so source coverage cannot be checked. "
            "Copy it verbatim from meta.batch_id."
        )
    if batch_id:
        expected_sources = db.get_batch_source_keys(batch_id)
        if not expected_sources:
            if db.is_batch_applied(batch_id):
                raise PatchValidationError(f"Batch '{batch_id}' was already applied.")
            if batch_id != db.get_sync_value("latest_batch_id"):
                raise PatchValidationError(
                    f"Unknown batch_id '{batch_id}'. Copy it verbatim from meta.batch_id."
                )
            warnings.append(
                f"Batch '{batch_id}' has 0 unprocessed items tagged with this exact batch_id."
            )
        else:
            missing = sorted(expected_sources - accounted_sources)
            if missing:
                msg = (
                    f"{len(missing)} exported source(s) in batch '{batch_id}' were NOT "
                    f"accounted for in patch.yaml:\n  - " + "\n  - ".join(missing)
                )
                if not allow_unaccounted:
                    raise PatchValidationError(
                        msg
                        + "\nAsk the AI to account for them, or rerun with --allow-unaccounted."
                    )
                warnings.append(msg)

    normalized = {
        "batch_id": batch_id,
        "add_tasks": add_tasks,
        "update_tasks": update_tasks,
        "complete_tasks": complete_tasks,
        "audit_ignored": audit_ignored,
        "accounted_sources": sorted(accounted_sources),
    }
    return normalized, warnings, clean_yaml


def apply_patch(
    db: WorkspaceDB,
    raw_text: str,
    *,
    dry_run: bool = False,
    allow_unaccounted: bool = False,
    allow_duplicate_sources: bool = False,
    completed_history_days: int = 30,
) -> PatchReport:
    data, warnings, clean_yaml = parse_and_validate_patch(
        db,
        raw_text,
        allow_unaccounted=allow_unaccounted,
        allow_duplicate_sources=allow_duplicate_sources,
        completed_history_days=completed_history_days,
    )

    report = PatchReport(
        batch_id=data["batch_id"],
        ignored_count=len(data["audit_ignored"]),
        warnings=warnings,
    )

    if dry_run:
        status_map = db.get_task_status_map()
        report.added = [
            f"[NEW|{t.get('project', 'General')}|{t.get('origin', 'other')}] {t['title']}"
            for t in data["add_tasks"]
        ]
        for item in data["update_tasks"]:
            tid = str(item["id"]).strip()
            old_st = status_map[tid]
            new_st = str(item["status"]).strip() if item.get("status") else old_st
            if old_st in CLOSED_STATUSES and new_st not in CLOSED_STATUSES:
                report.reopened.append(tid)
            elif old_st not in CLOSED_STATUSES and new_st in CLOSED_STATUSES:
                report.completed.append(tid)
            else:
                report.updated.append(tid)
        for item in data["complete_tasks"]:
            report.completed.append(str(item["id"]).strip())
        return report

    backup_path = db.create_backup(tag=data["batch_id"] or "manual")
    report.backup_path = str(backup_path)
    now = utc_now_iso()

    with db.connect() as conn:
        for item in data["add_tasks"]:
            new_id = db.allocate_task_id(conn)
            sources = _as_str_list(item.get("sources"), "sources")
            project = str(item.get("project") or "General").strip() or "General"
            origin = _normalize_origin(item.get("origin"), sources)
            category = _normalize_category(item.get("category"))
            status = str(item.get("status", "open")).strip()
            priority = str(item.get("priority", "medium")).strip()
            due_date = str(item["due"]).strip() if item.get("due") else None
            requester = str(item["requester"]).strip() if item.get("requester") else None
            notes = _append_note("", item.get("notes"))
            completed_at = now if status in CLOSED_STATUSES else None

            conn.execute(
                """
                INSERT INTO tasks (
                    id, title, project, origin, category, status, priority, due_date,
                    requester, notes, outcome, sources_json, created_at, updated_at, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    new_id,
                    str(item["title"]).strip(),
                    project,
                    origin,
                    category,
                    status,
                    priority,
                    due_date,
                    requester,
                    notes,
                    str(item.get("outcome", "")).strip(),
                    json.dumps(sources, ensure_ascii=False),
                    now,
                    now,
                    completed_at,
                ),
            )
            report.added.append(f"{new_id} [{project}|{origin}]: {item['title']}")

        for item in data["update_tasks"]:
            tid = str(item["id"]).strip()
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (tid,)).fetchone()
            old_status = row["status"]
            new_status = str(item["status"]).strip() if item.get("status") else old_status
            new_title = str(item["title"]).strip() if item.get("title") else row["title"]
            new_project = (
                str(item["project"]).strip() if item.get("project") else row["project"]
            )
            new_origin = (
                _normalize_origin(item["origin"], []) if item.get("origin") else row["origin"]
            )
            new_category = (
                _normalize_category(item["category"])
                if item.get("category")
                else row["category"]
            )
            new_priority = (
                str(item["priority"]).strip() if item.get("priority") else row["priority"]
            )
            new_due = (
                (str(item["due"]).strip() if item["due"] else None)
                if "due" in item
                else row["due_date"]
            )
            new_requester = (
                str(item["requester"]).strip()
                if item.get("requester")
                else row["requester"]
            )
            new_notes = _append_note(row["notes"], item.get("append_note"))
            new_outcome = (
                str(item["outcome"]).strip() if item.get("outcome") else row["outcome"]
            )
            existing_sources = json.loads(row["sources_json"] or "[]")
            merged_sources = _merge_sources(
                existing_sources, _as_str_list(item.get("add_sources"), "add_sources")
            )

            completed_at = row["completed_at"]
            if old_status in CLOSED_STATUSES and new_status not in CLOSED_STATUSES:
                completed_at = None
                report.reopened.append(f"{tid}: {new_title}")
            elif old_status not in CLOSED_STATUSES and new_status in CLOSED_STATUSES:
                completed_at = now
                report.completed.append(f"{tid}: {new_title}")
            else:
                report.updated.append(f"{tid}: {new_title}")

            conn.execute(
                """
                UPDATE tasks
                SET title = ?, project = ?, origin = ?, category = ?, status = ?,
                    priority = ?, due_date = ?, requester = ?, notes = ?, outcome = ?,
                    sources_json = ?, updated_at = ?, completed_at = ?
                WHERE id = ?
                """,
                (
                    new_title,
                    new_project,
                    new_origin,
                    new_category,
                    new_status,
                    new_priority,
                    new_due,
                    new_requester,
                    new_notes,
                    new_outcome,
                    json.dumps(merged_sources, ensure_ascii=False),
                    now,
                    completed_at,
                    tid,
                ),
            )

        for item in data["complete_tasks"]:
            tid = str(item["id"]).strip()
            row = conn.execute("SELECT * FROM tasks WHERE id = ?", (tid,)).fetchone()
            existing_sources = json.loads(row["sources_json"] or "[]")
            merged_sources = _merge_sources(
                existing_sources, _as_str_list(item.get("add_sources"), "add_sources")
            )
            outcome = str(item.get("outcome", "")).strip() or row["outcome"]
            completed_at = str(item["completed"]).strip() if item.get("completed") else now
            new_notes = _append_note(row["notes"], item.get("append_note"))

            conn.execute(
                """
                UPDATE tasks
                SET status = 'completed', outcome = ?, notes = ?,
                    sources_json = ?, updated_at = ?, completed_at = ?
                WHERE id = ?
                """,
                (
                    outcome,
                    new_notes,
                    json.dumps(merged_sources, ensure_ascii=False),
                    now,
                    completed_at,
                    tid,
                ),
            )
            report.completed.append(f"{tid}: {row['title']}")

        accounted: list[str] = data["accounted_sources"]
        raw_keys = [s for s in accounted if not s.startswith("transcript:")]
        tr_ids = [
            s.split("transcript:", 1)[1]
            for s in accounted
            if s.startswith("transcript:")
        ]

        if raw_keys:
            placeholders = ",".join("?" for _ in raw_keys)
            cur_raw = conn.execute(
                f"UPDATE raw_items SET processed = 1 "
                f"WHERE source_key IN ({placeholders}) AND processed = 0 "
                "AND (? IS NULL OR exported_batch_id = ?)",
                (*raw_keys, data["batch_id"], data["batch_id"]),
            )
            report.processed_raw_count = cur_raw.rowcount

        if tr_ids:
            placeholders = ",".join("?" for _ in tr_ids)
            cur_tr = conn.execute(
                f"UPDATE transcripts SET status = 'bundled' "
                f"WHERE file_id IN ({placeholders}) AND status = 'extracted' "
                "AND (? IS NULL OR exported_batch_id = ?)",
                (*tr_ids, data["batch_id"], data["batch_id"]),
            )
            report.processed_transcript_count = cur_tr.rowcount

        summary_dict = {
            "added": len(report.added),
            "updated": len(report.updated),
            "reopened": len(report.reopened),
            "completed": len(report.completed),
            "ignored": report.ignored_count,
            "processed_raw": report.processed_raw_count,
            "processed_transcripts": report.processed_transcript_count,
        }
        conn.execute(
            """
            INSERT INTO patch_logs (batch_id, applied_at, backup_path, patch_yaml, summary_json)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                data["batch_id"],
                now,
                str(backup_path),
                clean_yaml,
                json.dumps(summary_dict),
            ),
        )

    return report


def validate_transcript_extraction(raw_text: str) -> tuple[str, str]:
    clean_yaml = extract_yaml_block(
        raw_text,
        prefer_keys=("file_id", "my_action_items", "decisions"),
        allowed_top_keys=TRANSCRIPT_KEYS,
    )
    try:
        data = yaml.safe_load(clean_yaml)
    except yaml.YAMLError as exc:
        raise PatchValidationError(f"Invalid transcript YAML:\n{exc}") from exc

    if not isinstance(data, dict):
        preview = clean_yaml[:200].replace("\n", "\\n")
        raise PatchValidationError(
            f"Transcript extraction YAML must be a mapping (got {type(data).__name__}).\n"
            f"Clipboard/input preview: {preview!r}"
        )

    file_id = str(data.get("file_id", "")).strip()
    if not file_id:
        raise PatchValidationError("Transcript extraction YAML is missing 'file_id'.")

    return file_id, clean_yaml
