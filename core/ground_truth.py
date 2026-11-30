from __future__ import annotations

import json
import re
from typing import Any

from core import localtime
from core.db import WorkspaceDB, utc_now_iso

_PR_URL_RE = re.compile(r"github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)", re.IGNORECASE)
_PR_QUALIFIED_RE = re.compile(r"(?<![\w./-])([\w.-]+/[\w.-]+)#(\d+)\b")
_PR_BARE_RE = re.compile(r"(?:(?<![\w/])#|\bPR\s*#?)(\d+)\b", re.IGNORECASE)
_JIRA_RE = re.compile(r"\b([A-Z][A-Z0-9]{1,9}-\d+)\b")

AUTO_CLOSED = "[auto-closed]"
AUTO_SUGGESTED = "[auto-suggested]"


def _exact_refs(text: str, known: dict[str, str]) -> set[str]:
    refs = {f"github:{repo}#{num}" for repo, num in _PR_URL_RE.findall(text)}
    refs |= {f"github:{repo}#{num}" for repo, num in _PR_QUALIFIED_RE.findall(text)}
    refs |= {f"jira:{key}" for key in _JIRA_RE.findall(text)}
    # GitHub repo names are case-insensitive; raw_items keys are not.
    return {known.get(r.lower(), r) for r in refs}


def _bare_numbers(text: str) -> set[str]:
    return set(_PR_BARE_RE.findall(_PR_QUALIFIED_RE.sub(" ", _PR_URL_RE.sub(" ", text))))


def _load_items(db: WorkspaceDB) -> dict[str, dict[str, Any]]:
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT source_key, payload_json FROM raw_items "
            "WHERE source_type IN ('github', 'jira')"
        ).fetchall()
    return {r["source_key"]: json.loads(r["payload_json"]) for r in rows}


def _source_texts(db: WorkspaceDB, sources: list[str]) -> str:
    texts: list[str] = []
    for src in sources:
        payload = db.get_raw_item_payload(src) if src.startswith(("chat:", "gmail:")) else None
        if payload:
            texts += [str(payload.get(k) or "") for k in ("text", "subject", "body")]
    return "\n".join(texts)


def _task_links(
    db: WorkspaceDB, task: dict[str, Any], items: dict[str, dict[str, Any]]
) -> tuple[set[str], set[str], set[str], set[str]]:
    """(exact refs, mentioned refs, ambiguous refs, bare PR numbers in the title)"""
    known = {k.lower(): k for k in items}
    exact = _exact_refs(task["title"], known)
    exact |= {
        known.get(s.lower(), s) for s in task["sources"] if s.startswith(("github:", "jira:"))
    }
    rest = f"{task['notes']}\n{_source_texts(db, task['sources'])}"
    mentioned = _exact_refs(rest, known) - exact
    title_bare = _bare_numbers(task["title"])
    numbers = title_bare | _bare_numbers(task["notes"])
    ambiguous = {
        k
        for k in items
        if k.startswith("github:") and k.rsplit("#", 1)[1] in numbers
    } - exact - mentioned
    return exact, mentioned, ambiguous, title_bare


def _describe(ref: str, match: str, payload: dict[str, Any] | None) -> dict[str, Any]:
    out: dict[str, Any] = {"ref": ref, "match": match}
    if payload is None:
        out["state"] = "unknown (not synced)"
    elif ref.startswith("github:"):
        out |= {
            "title": payload.get("title"),
            "state": payload.get("live_state"),
            "my_review": payload.get("my_review"),
        }
    else:
        out |= {
            "title": payload.get("summary"),
            "state": payload.get("status"),
            "status_category": payload.get("status_category"),
        }
    return out


def build_ground_truth(db: WorkspaceDB) -> list[dict[str, Any]]:
    items = _load_items(db)
    out: list[dict[str, Any]] = []
    for task in db.get_active_tasks():
        exact, mentioned, ambiguous, _ = _task_links(db, task, items)
        links = [_describe(r, "exact", items.get(r)) for r in sorted(exact)]
        # An unsynced mention may be any word shaped like a key (UTF-8, CVE-2026).
        links += [_describe(r, "mentioned", items[r]) for r in sorted(mentioned) if r in items]
        links += [_describe(r, "ambiguous", items[r]) for r in sorted(ambiguous)]
        if links:
            out.append({"task_id": task["id"], "links": links})
    return out


def _is_done(ref: str, payload: dict[str, Any], *, reviewing: bool) -> bool:
    if ref.startswith("jira:"):
        return payload.get("status_category") == "Done"
    if payload.get("live_state") == "MERGED":
        return True
    return reviewing and (
        payload.get("live_state") == "CLOSED" or payload.get("my_review") == "APPROVED"
    )


def _decide(
    task: dict[str, Any],
    exact: set[str],
    title_bare: set[str],
    items: dict[str, dict[str, Any]],
    synced: set[str],
) -> tuple[str, list[str]] | None:
    category = task["category"]
    if category == "pr_review":
        refs, status = {r for r in exact if r.startswith("github:")}, "completed"
    elif category == "qa":
        refs, status = {r for r in exact if r.startswith("jira:")}, "completed"
    elif category in ("requirement", "action"):
        refs, status = set(exact), "suggested_done"
    else:
        return None

    if not refs or any(r not in items or r.split(":", 1)[0] not in synced for r in refs):
        return None
    covered = {r.rsplit("#", 1)[1] for r in refs if r.startswith("github:")}
    if category != "qa" and title_bare - covered:
        return None
    if not all(_is_done(r, items[r], reviewing=category == "pr_review") for r in refs):
        return None
    # A marker left by an earlier run means someone reopened the task since.
    if AUTO_CLOSED in task["notes"]:
        return None
    if status == "suggested_done" and (
        task["status"] == "suggested_done" or AUTO_SUGGESTED in task["notes"]
    ):
        return None
    return status, sorted(refs)


def auto_complete_tasks(db: WorkspaceDB, synced: set[str]) -> list[str]:
    """`synced`: source types fully refreshed in this run; stale states never close a task."""
    items = _load_items(db)
    changes: list[tuple[dict[str, Any], str, str]] = []
    for task in db.get_active_tasks():
        exact, _, _, title_bare = _task_links(db, task, items)
        decision = _decide(task, exact, title_bare, items, synced)
        if decision:
            status, refs = decision
            evidence = []
            for ref in refs:
                link = _describe(ref, "exact", items[ref])
                approved = link.get("state") == "OPEN" and link.get("my_review") == "APPROVED"
                evidence.append(f"{ref} is {'APPROVED by me' if approved else link['state']}")
            changes.append((task, status, "; ".join(evidence)))
    if not changes:
        return []

    backup_path = db.create_backup(tag="pre-auto-complete")
    now = utc_now_iso()
    report: list[str] = []
    with db.connect() as conn:
        for task, status, evidence in changes:
            done = status == "completed"
            marker = AUTO_CLOSED if done else AUTO_SUGGESTED
            notes = f"{task['notes']}\n[{localtime.today()}] {marker} {evidence}".strip()
            conn.execute(
                "UPDATE tasks SET status = ?, notes = ?, outcome = ?, updated_at = ?, "
                "completed_at = ? WHERE id = ?",
                (
                    status,
                    notes,
                    f"Auto-closed: {evidence}" if done else task["outcome"],
                    now,
                    now if done else None,
                    task["id"],
                ),
            )
            report.append(f"{task['id']} -> {status}: {evidence}")
        # `undo` restores the backup named by the newest patch_logs row.
        conn.execute(
            "INSERT INTO patch_logs (batch_id, applied_at, backup_path, patch_yaml, summary_json) "
            "VALUES (?, ?, ?, ?, ?)",
            (
                "auto-complete",
                now,
                str(backup_path),
                "\n".join(report),
                json.dumps({"auto_completed": len(report)}),
            ),
        )
    return report
