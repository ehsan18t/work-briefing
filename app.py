from __future__ import annotations

import argparse
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import yaml

from connectors.chat import chat_space_id, resolve_chat_role
from connectors.drive import (
    classify_transcript_quality,
    is_excluded_title,
    materialize_all_transcript_files,
    safe_filename,
)
from core import localtime
from core.db import WorkspaceDB, utc_now_iso
from core.ground_truth import auto_complete_tasks, build_ground_truth
from core.patcher import (
    PatchReport,
    PatchValidationError,
    apply_patch,
    validate_transcript_extraction,
)
from core.prompts import DAILY_BRIEFING_PROMPT, TRANSCRIPT_EXTRACTION_PROMPT

try:
    import pyperclip
except ImportError:
    pyperclip = None

_DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

_ORIGIN_BADGES = {
    "meeting": "Meeting",
    "chat_dm": "DM",
    "chat_group": "Group",
    "chat_channel": "Channel",
    "announcement": "Announcement",
    "email": "Email",
    "calendar": "Calendar",
    "github": "GitHub",
    "jira": "Jira",
    "other": "Other",
}


def normalize_date_bound(value: str | None, *, is_end: bool) -> str | None:
    if not value:
        return None
    val = value.strip()
    if _DATE_ONLY_RE.match(val):
        try:
            datetime.strptime(val, "%Y-%m-%d")
        except ValueError as exc:
            raise ValueError(f"Invalid calendar date '{val}'. Expected YYYY-MM-DD.") from exc
        return localtime.day_start_utc(val, plus_days=1 if is_end else 0)
    return val


def load_config(path: str | Path = "config.yaml") -> dict[str, Any]:
    cfg_path = Path(path)
    if not cfg_path.exists():
        raise FileNotFoundError(f"Config file not found: {cfg_path}")
    with cfg_path.open("r", encoding="utf-8") as f:
        config = yaml.safe_load(f)
    localtime.set_timezone(str(config.get("user", {}).get("timezone") or ""))
    return config


def get_db(config: dict[str, Any]) -> WorkspaceDB:
    st = config["storage"]
    return WorkspaceDB(db_path=st["db_path"], backup_dir=st.get("backup_dir", "backups"))


def copy_to_clipboard(text: str) -> bool:
    if pyperclip is None:
        return False
    try:
        pyperclip.copy(text)
        return True
    except Exception:
        return False


def read_from_clipboard() -> str:
    if pyperclip is None:
        raise RuntimeError("pyperclip is not installed; pass --file instead.")
    return pyperclip.paste()


def save_extracted_yaml_file(
    config: dict[str, Any],
    *,
    file_id: str,
    title: str,
    modified_time: str,
    extracted_yaml: str,
) -> Path:
    out_dir = Path(config.get("storage", {}).get("extracted_dir", "data/extracted"))
    out_dir.mkdir(parents=True, exist_ok=True)
    date_prefix = modified_time[:10] if len(modified_time) >= 10 else "undated"
    out_path = out_dir / f"{date_prefix}_{safe_filename(title)}_{file_id[:8]}.yaml"
    out_path.write_text(extracted_yaml.strip() + "\n", encoding="utf-8")
    return out_path


def _extract_human_briefing(ai_reply: str) -> str:
    cleaned = re.split(
        r"\n#{1,4}\s*PART\s*2\b.*", ai_reply, maxsplit=1, flags=re.IGNORECASE | re.DOTALL
    )[0]
    cleaned = re.sub(r"```[^\n]*\n\s*batch_id\s*:.*?```", "", cleaned, flags=re.DOTALL)
    return cleaned.strip()


def _render_task_table(tasks: list[dict[str, Any]], *, show_project: bool = False) -> list[str]:
    if show_project:
        lines = [
            "| ID | Project | Origin | Priority | Due | Requester | Task |",
            "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
        ]
    else:
        lines = [
            "| ID | Origin | Category | Priority | Due | Requester | Task |",
            "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
        ]
    for t in tasks:
        title = t["title"].replace("|", "\\|")
        req = (t["requester"] or "-").replace("|", "\\|")
        due = t["due_date"] or "-"
        origin = _ORIGIN_BADGES.get(t.get("origin", "other"), t.get("origin", "Other"))
        if show_project:
            lines.append(
                f"| `{t['id']}` | {t.get('project', 'General')} | {origin} | "
                f"{t['priority']} | {due} | {req} | {title} |"
            )
        else:
            lines.append(
                f"| `{t['id']}` | {origin} | {t.get('category', 'action')} | "
                f"{t['priority']} | {due} | {req} | {title} |"
            )
    return lines


def _render_active_tasks_markdown(db: WorkspaceDB, config: dict[str, Any]) -> str:
    tasks = db.get_active_tasks()
    if not tasks:
        return "## Active Tasks (Live DB Snapshot)\n\n_No active tasks right now._\n"

    core_tasks = [
        t for t in tasks
        if t["status"] != "suggested_done" and t.get("category") not in ("pr_review", "qa")
    ]
    pr_qa_tasks = [
        t for t in tasks
        if t["status"] != "suggested_done" and t.get("category") in ("pr_review", "qa")
    ]
    suggested = [t for t in tasks if t["status"] == "suggested_done"]

    proj_names: dict[str, str] = {}
    proj_order: list[str] = []
    for p in config.get("projects") or []:
        short = str(p.get("shorthand") or p.get("name", "")).strip()
        full = str(p.get("name") or short).strip()
        if short:
            proj_names[short] = f"{full} (`{short}`)" if full != short else full
            proj_order.append(short)

    out: list[str] = ["## Live DB Snapshot (Organized by Project & Origin)", ""]

    out.append(f"### A. Requirements & Deliverables ({len(core_tasks)})")
    if not core_tasks:
        out.append("\n_None open._\n")
    else:
        by_proj: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for t in core_tasks:
            by_proj[t.get("project") or "General"].append(t)

        ordered_keys = [k for k in proj_order if k in by_proj]
        ordered_keys += sorted(k for k in by_proj if k not in proj_order and k != "General")
        if "General" in by_proj:
            ordered_keys.append("General")

        for proj_key in ordered_keys:
            heading = proj_names.get(proj_key, proj_key)
            out.append(f"\n#### {heading}")
            out.extend(_render_task_table(by_proj[proj_key], show_project=False))
        out.append("")

    if pr_qa_tasks:
        out.append(f"### B. PR Reviews & QA Queue ({len(pr_qa_tasks)})")
        pr_qa_sorted = sorted(
            pr_qa_tasks,
            key=lambda x: (x.get("project", "General"), x.get("requester") or "", x["id"]),
        )
        out.extend(_render_task_table(pr_qa_sorted, show_project=True))
        out.append("")

    if suggested:
        out.append(f"### C. Pending Your Confirmation: `suggested_done` ({len(suggested)})")
        out.append("_Close all at once with: `python app.py close --all-suggested`_\n")
        out.extend(_render_task_table(suggested, show_project=True))
        out.append("")

    return "\n".join(out)


def save_briefing_markdown(
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    ai_reply: str,
    batch_id: str,
    window_label: str,
    is_final_chunk: bool = True,
) -> Path:
    out_dir = Path(config.get("storage", {}).get("briefings_dir", "briefings"))
    out_dir.mkdir(parents=True, exist_ok=True)

    today_str = localtime.today()
    human_part = _extract_human_briefing(ai_reply)
    active_tables = _render_active_tasks_markdown(db, config)
    doc = (
        f"# Daily Briefing: {today_str}\n"
        f"_Batch `{batch_id}` | Window: {window_label}_\n\n"
        f"{human_part}\n\n"
        f"---\n\n"
        f"{active_tables}"
    )

    dated_name = f"{today_str}.md" if is_final_chunk else f"{today_str}_{batch_id}.md"
    dated_path = out_dir / dated_name
    dated_path.write_text(doc, encoding="utf-8")

    if is_final_chunk:
        (out_dir / "LATEST.md").write_text(doc, encoding="utf-8")
    return dated_path


def run_all_syncs(
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    since_dt: datetime | None = None,
    until_dt: datetime | None = None,
    update_watermark: bool = True,
    auto_complete: bool = True,
) -> None:
    from connectors.auth import build_service, get_credentials
    from connectors.calendar import sync_calendar
    from connectors.chat import sync_chat
    from connectors.drive import sync_drive_transcripts
    from connectors.github import sync_github
    from connectors.gmail import sync_gmail
    from connectors.jira import sync_jira

    creds = get_credentials(config)

    print("[sync] Fetching Gmail...")
    gmail_svc = build_service(creds, "gmail", "v1")
    g_stats = sync_gmail(
        gmail_svc, db, config,
        since_dt=since_dt, until_dt=until_dt, update_watermark=update_watermark,
    )
    print(f"       Gmail: {g_stats}")

    print("[sync] Fetching Calendar...")
    cal_svc = build_service(creds, "calendar", "v3")
    c_stats, cal_doc_meta = sync_calendar(
        cal_svc, db, config, since_dt=since_dt, until_dt=until_dt
    )
    print(f"       Calendar: {c_stats} (attached Docs found: {len(cal_doc_meta)})")

    print("[sync] Fetching Google Chat...")
    chat_svc = build_service(creds, "chat", "v1")
    ch_stats = sync_chat(
        chat_svc, db, config,
        since_dt=since_dt, until_dt=until_dt, update_watermark=update_watermark,
    )
    print(f"       Chat: {ch_stats}")

    print("[sync] Fetching Drive Meeting Docs...")
    drive_svc = build_service(creds, "drive", "v3")
    docs_svc = build_service(creds, "docs", "v1")
    d_stats = sync_drive_transcripts(
        drive_svc, docs_svc, db, config,
        calendar_doc_meta=cal_doc_meta,
        since_dt=since_dt,
        update_watermark=update_watermark,
    )
    print(f"       Drive Transcripts: {d_stats}")

    print("[sync] Fetching GitHub...")
    gh_stats = sync_github(db, config, since_dt=since_dt)
    print(f"       GitHub: {gh_stats}")

    print("[sync] Fetching Jira...")
    j_stats = sync_jira(db, config, since_dt=since_dt)
    print(f"       Jira: {j_stats}")

    if auto_complete:
        synced = {
            name for name, s in (("github", gh_stats), ("jira", j_stats)) if s.get("complete")
        }
        for line in auto_complete_tasks(db, synced):
            print(f"[auto-complete] {line}")


def _todays_schedule(db: WorkspaceDB) -> list[dict[str, Any]]:
    today = localtime.today()
    events: list[dict[str, Any]] = []
    for payload in db.get_calendar_payloads():
        start, end = payload.get("start") or "", payload.get("end") or ""
        if payload.get("status") == "cancelled" or not start:
            continue
        if len(start) == 10:
            # Google's all-day end date is exclusive.
            on_today = start <= today < (end or start) or start == today
        else:
            on_today = localtime.local_day(start) <= today <= localtime.local_day(end or start)
        if on_today:
            events.append(
                {k: payload[k] for k in ("title", "start", "end", "my_rsvp", "location") if k in payload}
            )
    return sorted(events, key=lambda e: e["start"])


def build_daily_bundle_yaml(
    db: WorkspaceDB,
    config: dict[str, Any],
    batch_id: str,
    raw_items: list[dict[str, Any]],
    extracted_transcripts: list[dict[str, Any]],
) -> str:
    user_cfg = config.get("user", {})
    chat_cfg = config.get("chat", {})
    history_days = int(config["storage"].get("completed_history_days", 30))
    ctx_limit = int(chat_cfg.get("thread_context_messages", 3))

    active_out = []
    for t in db.get_active_tasks():
        entry: dict[str, Any] = {
            "id": t["id"],
            "title": t["title"],
            "project": t.get("project", "General"),
            "origin": t.get("origin", "other"),
            "category": t.get("category", "action"),
            "status": t["status"],
            "priority": t["priority"],
            "due": t["due_date"],
            "requester": t["requester"],
            "sources": t["sources"],
        }
        if t["notes"]:
            entry["notes"] = t["notes"]
        active_out.append(entry)

    completed_out = [
        {
            "id": t["id"],
            "title": t["title"],
            "project": t.get("project", "General"),
            "origin": t.get("origin", "other"),
            "status": t["status"],
            "completed": localtime.local_day(t["completed_at"] or t["updated_at"]),
            "requester": t["requester"],
            "sources": t["sources"],
            "outcome": t["outcome"],
        }
        for t in db.get_completed_tasks_window(days=history_days)
    ]

    calendar_out = []
    github_out = []
    jira_out = []
    chat_groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    email_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for item in raw_items:
        stype = item["source_type"]
        if stype == "calendar":
            calendar_out.append({"source_key": item["source_key"], **item["payload"]})
        elif stype == "chat":
            key = (item["container"] or "Chat", item["thread_id"] or item["source_key"])
            chat_groups[key].append(item)
        elif stype == "gmail":
            email_groups[item["thread_id"] or item["source_key"]].append(item)
        elif stype == "github":
            github_out.append({"source_key": item["source_key"], **item["payload"]})
        elif stype == "jira":
            jira_out.append({"source_key": item["source_key"], **item["payload"]})
        else:
            raise ValueError(f"No bundle section for source_type '{stype}'.")

    chat_out = []
    for (space_name, thread_id), msgs in chat_groups.items():
        new_keys = {m["source_key"] for m in msgs}
        prior_raw = db.get_thread_context("chat", thread_id, new_keys, limit=ctx_limit)
        prior_ctx = [
            f"[{localtime.local_minute(p['timestamp'])}] {p.get('sender', '?')}: {p.get('text', '')[:300]}"
            for p in prior_raw
        ]
        role = (
            msgs[0]["payload"].get("channel_role")
            or resolve_chat_role(
                chat_cfg, container_label=space_name, space_id=chat_space_id(msgs[0]["source_key"])
            )
            or "general"
        )
        block: dict[str, Any] = {
            "space": space_name,
            "channel_role": role,
            "thread_id": thread_id,
        }
        if prior_ctx:
            block["prior_context_readonly"] = prior_ctx
        block["new_messages"] = [
            {
                "source_key": m["source_key"],
                "time": localtime.local_stamp(m["timestamp"]),
                "sender": m["payload"].get("sender"),
                "text": m["payload"].get("text"),
                **(
                    {"attachments": m["payload"]["attachments"]}
                    if m["payload"].get("attachments")
                    else {}
                ),
            }
            for m in msgs
        ]
        chat_out.append(block)

    emails_out = []
    for thread_id, msgs in email_groups.items():
        new_keys = {m["source_key"] for m in msgs}
        prior_raw = db.get_thread_context("gmail", thread_id, new_keys, limit=2)
        prior_ctx = [
            f"[{localtime.local_day(p['timestamp'])}] {p.get('from', '?')}: {p.get('subject', '')}"
            for p in prior_raw
        ]
        block = {"thread_id": thread_id}
        if prior_ctx:
            block["prior_context_readonly"] = prior_ctx
        block["new_messages"] = [
            {"source_key": m["source_key"], "time": localtime.local_stamp(m["timestamp"]), **m["payload"]}
            for m in msgs
        ]
        emails_out.append(block)

    meetings_out = []
    for tr in extracted_transcripts:
        try:
            parsed = yaml.safe_load(tr["extracted_yaml"])
        except Exception:
            parsed = {"raw": tr["extracted_yaml"]}
        meetings_out.append(
            {
                "source_key": f"transcript:{tr['file_id']}",
                "title": tr["title"],
                "extracted": parsed,
            }
        )

    bundle = {
        "meta": {
            "batch_id": batch_id,
            "briefing_date": localtime.today(),
            "user_name": user_cfg.get("name", ""),
            "user_aliases": user_cfg.get("aliases", []),
            "user_email": user_cfg.get("email", ""),
            "timezone": user_cfg.get("timezone", "UTC"),
            "my_projects": config.get("projects") or [],
        },
        "todays_schedule_readonly": _todays_schedule(db),
        "active_tasks": active_out,
        "ground_truth_for_active_tasks": build_ground_truth(db),
        "completed_last_30_days": completed_out,
        "new_items": {
            "calendar_events": calendar_out,
            "chat_threads": chat_out,
            "emails": emails_out,
            "extracted_meetings": meetings_out,
            "github_prs": github_out,
            "jira_issues": jira_out,
        },
    }
    return yaml.safe_dump(bundle, sort_keys=False, allow_unicode=True, width=100)


def _build_transcript_prompt(target: dict[str, Any], config: dict[str, Any]) -> str:
    user_cfg = config.get("user", {})
    header = TRANSCRIPT_EXTRACTION_PROMPT.format(
        user_name=user_cfg.get("name", ""),
        user_aliases=", ".join(user_cfg.get("aliases", [])),
        user_email=user_cfg.get("email", ""),
        file_id=target["file_id"],
        title=target["title"],
    )
    return f"{header}\n{target['raw_markdown']}\n"


def _export_single_transcript(
    target: dict[str, Any],
    config: dict[str, Any],
    *,
    remaining: int,
    no_copy: bool = False,
) -> tuple[Path, str]:
    full_prompt = _build_transcript_prompt(target, config)
    export_dir = Path(config["storage"].get("export_dir", "exports"))
    export_dir.mkdir(parents=True, exist_ok=True)
    out_file = export_dir / f"transcript_{target['file_id']}.txt"
    out_file.write_text(full_prompt, encoding="utf-8")

    copied = False if no_copy else copy_to_clipboard(full_prompt)
    print(
        f"[transcript] Exported '{target['title']}' ({target['file_id']}) "
        f"[~{len(full_prompt) // 4:,} tokens]. Remaining in window: {remaining}"
    )
    if target.get("status") == "auto_skipped":
        print(f"[transcript] Note: This doc was auto-skipped ({target.get('skip_reason')}).")
    print(f"[transcript] Saved to: {out_file}")
    if copied:
        print("[transcript] Copied to clipboard!")
    return out_file, full_prompt


def _export_daily_bundle(
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    from_iso: str | None = None,
    to_iso: str | None = None,
    no_copy: bool = False,
    quiet: bool = False,
) -> tuple[str, Path, str, int, int]:
    batch_id, raw_items, extracted_tr = db.prepare_export_batch(
        from_iso=from_iso, to_iso=to_iso
    )
    yaml_body = build_daily_bundle_yaml(db, config, batch_id, raw_items, extracted_tr)
    full_prompt = f"{DAILY_BRIEFING_PROMPT}\n```yaml\n{yaml_body}```\n"

    export_dir = Path(config["storage"].get("export_dir", "exports"))
    export_dir.mkdir(parents=True, exist_ok=True)
    out_file = export_dir / f"{batch_id}.txt"
    out_file.write_text(full_prompt, encoding="utf-8")

    copied = False if no_copy else copy_to_clipboard(full_prompt)
    if not quiet:
        print(f"[export] Batch ID: {batch_id}")
        print(
            f"[export] Bundled {len(raw_items)} new raw item(s) + "
            f"{len(extracted_tr)} extracted meeting(s) (~{len(full_prompt) // 4:,} tokens)."
        )
        print(f"[export] Saved to: {out_file}")
        if copied:
            print("[export] Copied to clipboard! Open a fresh AI chat and press Ctrl+V.")
    return batch_id, out_file, full_prompt, len(raw_items), len(extracted_tr)


def _next_utc_day(day: str) -> str:
    following = datetime.strptime(day, "%Y-%m-%d") + timedelta(days=1)
    return following.strftime("%Y-%m-%dT00:00:00")


def _plan_chronological_chunks(
    db: WorkspaceDB,
    *,
    from_iso: str | None,
    to_iso: str | None,
    max_chunk_tokens: int = 35000,
    max_chunk_items: int = 200,
) -> list[tuple[str | None, str | None, str]]:
    day_stats: dict[str, list[int]] = defaultdict(lambda: [0, 0])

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

    with db.connect() as conn:
        for r in conn.execute(
            f"SELECT substr(item_timestamp, 1, 10) AS day, "
            f"SUM(length(payload_json)) AS chars, COUNT(*) AS cnt "
            f"FROM raw_items WHERE {' AND '.join(raw_clauses)} GROUP BY day",
            raw_params,
        ).fetchall():
            day_stats[r["day"]][0] += int((r["chars"] or 0) // 4) + int(r["cnt"]) * 25
            day_stats[r["day"]][1] += int(r["cnt"])

        for r in conn.execute(
            f"SELECT substr(modified_time, 1, 10) AS day, "
            f"SUM(length(COALESCE(extracted_yaml, ''))) AS chars, COUNT(*) AS cnt "
            f"FROM transcripts WHERE {' AND '.join(tr_clauses)} GROUP BY day",
            tr_params,
        ).fetchall():
            day_stats[r["day"]][0] += int((r["chars"] or 0) // 4) + int(r["cnt"]) * 40
            day_stats[r["day"]][1] += int(r["cnt"])

    if not day_stats:
        return [(from_iso, to_iso, "no new items, active task review")]

    total_tokens = sum(v[0] for v in day_stats.values())
    total_items = sum(v[1] for v in day_stats.values())
    days_sorted = sorted(day_stats.keys())

    if total_tokens <= max_chunk_tokens and total_items <= max_chunk_items:
        return [(from_iso, to_iso, f"{days_sorted[0]} to {days_sorted[-1]}")]

    chunks: list[tuple[str | None, str | None, str]] = []
    cur_start = days_sorted[0]
    cur_end = days_sorted[0]
    cur_tok = 0
    cur_cnt = 0

    for day in days_sorted:
        d_tok, d_cnt = day_stats[day]
        if cur_cnt > 0 and (
            cur_tok + d_tok > max_chunk_tokens or cur_cnt + d_cnt > max_chunk_items
        ):
            chunks.append(
                (f"{cur_start}T00:00:00", _next_utc_day(cur_end), f"{cur_start} to {cur_end}")
            )
            cur_start = day
            cur_end = day
            cur_tok = d_tok
            cur_cnt = d_cnt
        else:
            cur_end = day
            cur_tok += d_tok
            cur_cnt += d_cnt

    chunks.append(
        (
            f"{cur_start}T00:00:00",
            to_iso if to_iso is not None else _next_utc_day(cur_end),
            f"{cur_start} to {cur_end}",
        )
    )
    if from_iso is not None and chunks:
        chunks[0] = (from_iso, chunks[0][1], chunks[0][2])
    return chunks


def _print_patch_report(report: PatchReport, *, dry_run: bool = False) -> None:
    prefix = "[dry-run]" if dry_run else "[apply]"
    print(f"\n{prefix} Success for batch: {report.batch_id}")
    for sym, label, items in (
        ("+", "Added", report.added),
        ("~", "Updated", report.updated),
        ("↻", "Reopened", report.reopened),
        ("✓", "Completed", report.completed),
    ):
        print(f"  {sym} {label:<10} {len(items)}")
        for x in items:
            print(f"      {x}")
    print(f"  · {'Ignored':<10} {report.ignored_count}")
    if not dry_run:
        print(
            f"  Marked processed: {report.processed_raw_count} raw item(s), "
            f"{report.processed_transcript_count} transcript(s)."
        )
        print(f"  Backup saved at: {report.backup_path}")
    for w in report.warnings:
        print(f"  [!] Warning: {w}")


def _prompt_input(msg: str) -> str:
    try:
        return input(msg).strip().lower()
    except (KeyboardInterrupt, EOFError):
        print("\nInterrupted cleanly. No unconfirmed changes were applied.")
        sys.exit(0)


def cmd_auto(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    from core.llm import LLMClient

    from_iso = normalize_date_bound(args.from_date, is_end=False)
    to_iso = normalize_date_bound(args.to_date, is_end=True)

    llm_cfg = config.get("llm", {})
    transcript_model = str(llm_cfg.get("transcript_model", "gemini-3.5-flash-lite"))
    transcript_thinking = llm_cfg.get("transcript_thinking_level", "medium")
    briefing_model = str(llm_cfg.get("briefing_model", "gemini-3.5-flash-lite"))
    briefing_thinking = llm_cfg.get("briefing_thinking_level", "high")
    max_val_retries = int(llm_cfg.get("max_validation_retries", 2))
    max_chunk_tokens = int(llm_cfg.get("max_chunk_tokens", 35000))
    history_days = int(config["storage"].get("completed_history_days", 30))
    transcripts_dir = config.get("storage", {}).get("transcripts_dir", "data/transcripts")

    llm = LLMClient(config)

    if not args.no_sync:
        run_all_syncs(db, config, auto_complete=not args.dry_run)
    written_md = materialize_all_transcript_files(db, transcripts_dir)
    if written_md:
        print(f"[auto] Saved {written_md} transcript Markdown file(s) to {transcripts_dir}/")

    total_in_tokens = 0
    total_out_tokens = 0

    if not args.skip_transcripts:
        pending = db.get_pending_transcripts(from_iso=from_iso, to_iso=to_iso)
        if args.max_transcripts is not None:
            pending = pending[: args.max_transcripts]
        if pending:
            print(f"\n[auto] Extracting {len(pending)} pending transcript(s) using {transcript_model}...")
        for idx, tr in enumerate(pending, start=1):
            prompt = _build_transcript_prompt(tr, config)
            messages: list[tuple[str, str]] = [("user", prompt)]
            print(f"[auto] Transcript {idx}/{len(pending)}: {tr['title']} (~{len(prompt)//4:,} tok)...")

            for attempt in range(max_val_retries + 1):
                res = llm.generate(
                    messages, model=transcript_model, thinking_level=transcript_thinking
                )
                total_in_tokens += res.input_tokens
                total_out_tokens += res.output_tokens
                try:
                    file_id, clean_yaml = validate_transcript_extraction(res.text)
                    if file_id != tr["file_id"]:
                        raise PatchValidationError(
                            f"Returned file_id '{file_id}', expected '{tr['file_id']}'."
                        )
                    if not args.dry_run:
                        db.save_transcript_extraction(file_id, clean_yaml)
                        saved_yaml = save_extracted_yaml_file(
                            config,
                            file_id=file_id,
                            title=tr["title"],
                            modified_time=tr["modified_time"],
                            extracted_yaml=clean_yaml,
                        )
                        print(
                            f"       Saved -> {saved_yaml} "
                            f"(in: {res.input_tokens:,}, out: {res.output_tokens:,} tok)"
                        )
                    else:
                        print(
                            f"       [dry-run] Validated '{tr['title']}' "
                            f"(in: {res.input_tokens:,}, out: {res.output_tokens:,} tok)"
                        )
                    break
                except (PatchValidationError, KeyError) as exc:
                    if attempt < max_val_retries:
                        print(f"       [auto] Transcript YAML retry ({attempt + 1}/{max_val_retries}): {exc}")
                        messages.append(("model", res.text or "(empty reply)"))
                        messages.append(
                            (
                                "user",
                                f"Validation failed:\n{exc}\n\n"
                                f'Output ONLY a single valid fenced ```yaml block with file_id: "{tr["file_id"]}".',
                            )
                        )
                    else:
                        print(f"       [auto] WARNING: Skipped '{tr['title']}' after retries: {exc}")

    chunks = _plan_chronological_chunks(
        db, from_iso=from_iso, to_iso=to_iso, max_chunk_tokens=max_chunk_tokens
    )
    print(f"\n[auto] Running {len(chunks)} briefing chunk(s) using {briefing_model}...")

    last_briefing_path: Path | None = None
    for c_idx, (c_from, c_to, label) in enumerate(chunks, start=1):
        is_final = c_idx == len(chunks)
        batch_id, _, full_prompt, raw_cnt, tr_cnt = _export_daily_bundle(
            db, config, from_iso=c_from, to_iso=c_to, no_copy=True, quiet=True
        )
        print(
            f"\n[auto] Chunk {c_idx}/{len(chunks)} [{label}] Batch {batch_id} "
            f"({raw_cnt} raw + {tr_cnt} meetings, ~{len(full_prompt)//4:,} tok)..."
        )

        messages = [("user", full_prompt)]
        first_reply = ""
        valid_patch_text: str | None = None
        fallback_unaccounted = False

        for attempt in range(max_val_retries + 1):
            res = llm.generate(
                messages, model=briefing_model, thinking_level=briefing_thinking
            )
            total_in_tokens += res.input_tokens
            total_out_tokens += res.output_tokens
            if attempt == 0:
                first_reply = res.text

            try:
                apply_patch(
                    db,
                    res.text,
                    dry_run=True,
                    allow_unaccounted=args.allow_unaccounted,
                    allow_duplicate_sources=args.force_dup,
                    completed_history_days=history_days,
                )
                valid_patch_text = res.text
                break
            except PatchValidationError as exc:
                first_line = str(exc).splitlines()[0]
                if attempt < max_val_retries:
                    print(
                        f"       [auto] Patch validation caught issue "
                        f"(self-heal {attempt + 1}/{max_val_retries}): {first_line}"
                    )
                    messages.append(("model", res.text or "(empty reply)"))
                    messages.append(
                        (
                            "user",
                            f"Your `patch.yaml` failed strict validation with this exact error:\n"
                            f"{exc}\n\n"
                            f"Fix the issues above so EVERY exported source_key is accounted for "
                            f"and no duplicate sources are added. Output ONLY the corrected fenced "
                            f'```yaml block with batch_id: "{batch_id}".',
                        )
                    )
                else:
                    print(
                        f"       [auto] Warning: Still had validation warnings after retries ({first_line}). "
                        "Applying safely with allow_unaccounted=True (omitted items remain unprocessed)."
                    )
                    valid_patch_text = res.text
                    fallback_unaccounted = True

        if valid_patch_text is None:
            print(f"       [auto] ERROR: Could not validate chunk {c_idx}. Stopping.")
            sys.exit(1)

        try:
            report = apply_patch(
                db,
                valid_patch_text,
                dry_run=args.dry_run,
                allow_unaccounted=(args.allow_unaccounted or fallback_unaccounted),
                allow_duplicate_sources=(args.force_dup or fallback_unaccounted),
                completed_history_days=history_days,
            )
        except PatchValidationError as exc:
            print(f"       [auto] ERROR applying chunk {c_idx}: {exc}")
            sys.exit(1)

        _print_patch_report(report, dry_run=args.dry_run)

        if not args.dry_run:
            last_briefing_path = save_briefing_markdown(
                db,
                config,
                ai_reply=first_reply,
                batch_id=batch_id,
                window_label=label,
                is_final_chunk=is_final,
            )
            print(f"  Briefing saved: {last_briefing_path}")

    print(
        f"\n[auto] Finished! Total LLM tokens used: "
        f"{total_in_tokens:,} in + {total_out_tokens:,} out = "
        f"{total_in_tokens + total_out_tokens:,} total."
    )
    if last_briefing_path:
        latest_path = Path(config.get("storage", {}).get("briefings_dir", "briefings")) / "LATEST.md"
        print(f"[auto] Open your latest briefing here: {latest_path}")


def cmd_list_spaces(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    chat_cfg = config.get("chat", {})
    if args.live:
        from connectors.auth import build_service, get_credentials
        from connectors.chat import list_live_spaces

        creds = get_credentials(config)
        chat_svc = build_service(creds, "chat", "v1")
        spaces = list_live_spaces(chat_svc)
        named = [s for s in spaces if s.get("spaceType") == "SPACE"]
        dms = [s for s in spaces if s.get("spaceType") == "DIRECT_MESSAGE"]
        groups = [s for s in spaces if s.get("spaceType") == "GROUP_CHAT"]

        print(f"\nNamed Spaces from Google Chat API ({len(named)}), copy desired names into config.yaml -> chat.channels:")
        for s in sorted(named, key=lambda x: (x.get("displayName") or "").lower()):
            dname = s.get("displayName") or "(Unnamed)"
            sid = s.get("name", "")
            role = resolve_chat_role(chat_cfg, space_type="SPACE", display_name=dname, space_id=sid)
            tag = f"[{role}]" if role else "[NOT ALLOWED]"
            print(f'  {tag:<15} "{dname}"  ({sid})')
        print(f"\nDirect Messages: {len(dms)} (include_dms={chat_cfg.get('include_dms', True)})")
        print(f"Group Chats:     {len(groups)} (include_group_chats={chat_cfg.get('include_group_chats', True)})")
        return

    rows = db.list_chat_containers()
    if not rows:
        print("[list-spaces] No Chat messages in DB yet. Run with `--live` to query Google Chat API.")
        return

    spaces_rows = [r for r in rows if (r["container"] or "").endswith("(SPACE)")]
    other_rows = [r for r in rows if not (r["container"] or "").endswith("(SPACE)")]

    print(f"\nNamed Spaces in workspace.db ({len(spaces_rows)}), copy desired names into config.yaml -> chat.channels:")
    for r in spaces_rows:
        clean = (r["container"] or "").removesuffix(" (SPACE)").strip()
        role = resolve_chat_role(
            chat_cfg,
            container_label=r["container"] or "",
            space_id=chat_space_id(r["sample_key"]),
        )
        tag = f"[{role}]" if role else "[NOT ALLOWED]"
        print(f'  {tag:<15} {r["msg_count"]:>4} msgs | "{clean}"')

    print(f"\nDMs & Group Chats in workspace.db ({len(other_rows)} conversations, "
          f"{sum(r['msg_count'] for r in other_rows)} msgs total)")
    print("Tip: Run `python app.py list-spaces --live` to also see spaces with 0 recent messages.")


def cmd_close(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    if not args.all_suggested and not args.task_ids:
        print("[close] Specify Task IDs (e.g. `python app.py close T-043 T-044`) or `--all-suggested`.")
        sys.exit(1)

    status = "cancelled" if args.cancel else "completed"
    closed, backup = db.close_tasks(
        args.task_ids,
        all_suggested=args.all_suggested,
        status=status,
        outcome=args.outcome,
    )
    print(f"[close] Marked {len(closed)} task(s) as '{status}': {closed}")
    print(f"[close] Backup saved at: {backup}")


def cmd_reset_tasks(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    chat_cfg = config.get("chat", {})
    channels = chat_cfg.get("channels") or {}
    allowed_cnt = sum(len(channels.get(r) or []) for r in ("work", "general", "announcement", "learning"))

    print("[reset-tasks] This will:")
    print("  1. Create a full SQLite backup in backups/")
    print("  2. Clear existing tasks and rebuild cleanly using your new `projects` & `chat.channels` rules")
    print("  3. KEEP all fetched Gmail/Calendar/Chat/GitHub/Jira items AND all already-extracted meeting transcripts")
    print(f"  4. Apply your current chat.channels allowlist ({allowed_cnt} named Space(s) configured + DMs/Groups)")

    if not args.yes:
        ans = _prompt_input("\nProceed with reset-tasks? [y/N] > ")
        if ans not in ("y", "yes"):
            print("[reset-tasks] Cancelled.")
            return

    summary = db.reset_tasks_for_rebuild(
        resolve_chat_role=lambda container, source_key: resolve_chat_role(
            chat_cfg, container_label=container, space_id=chat_space_id(source_key)
        )
    )
    print("\n[reset-tasks] Done!")
    print(yaml.safe_dump(summary, sort_keys=False))
    print("Now rebuild your spotless v3 task DB & briefing with:")
    print("  python app.py auto --no-sync")


def cmd_daily(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    from_iso = normalize_date_bound(args.from_date, is_end=False)
    to_iso = normalize_date_bound(args.to_date, is_end=True)

    if not args.no_sync:
        run_all_syncs(db, config)
    materialize_all_transcript_files(
        db, config.get("storage", {}).get("transcripts_dir", "data/transcripts")
    )

    if not args.skip_transcripts:
        pending = db.get_pending_transcripts(from_iso=from_iso, to_iso=to_iso)
        if pending:
            print(f"\n[daily] {len(pending)} meeting transcript(s) await one-time extraction.")
            for idx, tr in enumerate(pending, start=1):
                print(f"\n--- Transcript {idx}/{len(pending)} ---")
                _, tr_prompt = _export_single_transcript(
                    tr, config, remaining=len(pending) - idx, no_copy=args.no_copy
                )
                stop_all = False
                while True:
                    choice = _prompt_input(
                        "  [Enter] save extraction | [s] skip doc | [c] re-copy | [q] go to briefing > "
                    )
                    if choice == "q":
                        stop_all = True
                        break
                    if choice == "s":
                        db.mark_transcript_skipped(tr["file_id"], reason="Skipped during daily workflow")
                        break
                    if choice == "c":
                        copy_to_clipboard(tr_prompt)
                        continue
                    if choice == "":
                        try:
                            file_id, clean_yaml = validate_transcript_extraction(read_from_clipboard())
                            if file_id != tr["file_id"]:
                                raise PatchValidationError(
                                    f"Expected file_id '{tr['file_id']}', got '{file_id}'."
                                )
                            db.save_transcript_extraction(file_id, clean_yaml)
                            save_extracted_yaml_file(
                                config,
                                file_id=file_id,
                                title=tr["title"],
                                modified_time=tr["modified_time"],
                                extracted_yaml=clean_yaml,
                            )
                            print(f"[daily] Saved extraction for '{tr['title']}'.")
                            break
                        except (PatchValidationError, KeyError) as exc:
                            print(f"\n[daily] Validation failed:\n{exc}\n")
                if stop_all:
                    break

    print("\n--- Daily Briefing Export ---")
    _, _, bundle_prompt, _, _ = _export_daily_bundle(
        db, config, from_iso=from_iso, to_iso=to_iso, no_copy=args.no_copy
    )
    history_days = int(config["storage"].get("completed_history_days", 30))

    while True:
        choice = _prompt_input(
            "\n  Paste in fresh AI chat, copy `patch.yaml`, then press:\n"
            "  [Enter] preview & apply | [c] re-copy bundle | [q] exit > "
        )
        if choice == "q":
            return
        if choice == "c":
            copy_to_clipboard(bundle_prompt)
            continue
        if choice != "":
            continue

        raw_text = read_from_clipboard()
        try:
            preview = apply_patch(
                db, raw_text, dry_run=True,
                allow_unaccounted=args.allow_unaccounted,
                allow_duplicate_sources=args.force_dup,
                completed_history_days=history_days,
            )
        except PatchValidationError as exc:
            print(f"\n[daily] VALIDATION FAILED:\n{exc}")
            continue

        _print_patch_report(preview, dry_run=True)
        if _prompt_input("\n  Commit to workspace.db? [Y/n] > ") in ("", "y", "yes"):
            report = apply_patch(
                db, raw_text, dry_run=False,
                allow_unaccounted=args.allow_unaccounted,
                allow_duplicate_sources=args.force_dup,
                completed_history_days=history_days,
            )
            _print_patch_report(report, dry_run=False)
            return


def cmd_export(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    from_iso = normalize_date_bound(args.from_date, is_end=False)
    to_iso = normalize_date_bound(args.to_date, is_end=True)
    if not args.no_sync:
        run_all_syncs(db, config)
    materialize_all_transcript_files(
        db, config.get("storage", {}).get("transcripts_dir", "data/transcripts")
    )
    _export_daily_bundle(db, config, from_iso=from_iso, to_iso=to_iso, no_copy=args.no_copy)


def cmd_apply(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    raw_text = (
        Path(args.file).read_text(encoding="utf-8") if args.file else read_from_clipboard()
    )
    history_days = int(config["storage"].get("completed_history_days", 30))
    try:
        report = apply_patch(
            db, raw_text, dry_run=args.dry_run,
            allow_unaccounted=args.allow_unaccounted,
            allow_duplicate_sources=args.force_dup,
            completed_history_days=history_days,
        )
    except PatchValidationError as exc:
        print(f"\n[apply] VALIDATION FAILED:\n{exc}")
        sys.exit(1)
    _print_patch_report(report, dry_run=args.dry_run)


def cmd_export_transcript(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    from_iso = normalize_date_bound(args.from_date, is_end=False)
    to_iso = normalize_date_bound(args.to_date, is_end=True)
    if args.file_id:
        target = db.get_transcript_by_id(args.file_id)
        if not target:
            print(f"[transcript] File ID '{args.file_id}' not found.")
            sys.exit(1)
        remaining = len(db.get_pending_transcripts(from_iso=from_iso, to_iso=to_iso))
    else:
        pending = db.get_pending_transcripts(from_iso=from_iso, to_iso=to_iso)
        if not pending:
            print("[transcript] No pending transcripts.")
            return
        target = pending[0]
        remaining = len(pending) - 1
    _export_single_transcript(target, config, remaining=remaining, no_copy=args.no_copy)


def cmd_apply_transcript(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    raw_text = (
        Path(args.file).read_text(encoding="utf-8") if args.file else read_from_clipboard()
    )
    try:
        file_id, clean_yaml = validate_transcript_extraction(raw_text)
        tr = db.get_transcript_by_id(file_id)
        db.save_transcript_extraction(file_id, clean_yaml)
        if tr:
            save_extracted_yaml_file(
                config, file_id=file_id, title=tr["title"],
                modified_time=tr["modified_time"], extracted_yaml=clean_yaml,
            )
    except (PatchValidationError, KeyError) as exc:
        print(f"[transcript] Failed:\n{exc}")
        sys.exit(1)
    print(f"[transcript] Saved extraction for '{file_id}'.")


def cmd_skip_transcript(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    pending = db.get_pending_transcripts()
    if not pending:
        print("[transcript] No pending transcripts to skip.")
        return
    target = (
        next((p for p in pending if p["file_id"] == args.file_id), None)
        if args.file_id else pending[0]
    )
    if not target:
        print(f"[transcript] File ID '{args.file_id}' is not pending.")
        sys.exit(1)
    db.mark_transcript_skipped(target["file_id"], reason="Manually skipped by user")
    print(f"[transcript] Skipped '{target['title']}' ({target['file_id']}).")


def cmd_recheck_transcripts(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    cfg = config.get("drive_transcripts", {})
    excluded = list(cfg.get("exclude_title_keywords") or [])
    min_chars = int(cfg.get("min_substantive_chars", 80))
    pending = db.get_pending_transcripts()
    skipped_cnt = 0
    for tr in pending:
        if is_excluded_title(tr["title"], excluded):
            db.mark_transcript_skipped(tr["file_id"], reason="Matched exclude_title_keywords")
            skipped_cnt += 1
            continue
        status, reason = classify_transcript_quality(
            tr["title"], tr["raw_markdown"], min_substantive_chars=min_chars
        )
        if status == "auto_skipped":
            with db.connect() as conn:
                conn.execute(
                    "UPDATE transcripts SET status = 'auto_skipped', skip_reason = ?, "
                    "updated_at = ? WHERE file_id = ?",
                    (reason, utc_now_iso(), tr["file_id"]),
                )
            skipped_cnt += 1
    print(f"[recheck] Checked {len(pending)}: {skipped_cnt} skipped/excluded, {len(pending) - skipped_cnt} ready.")


def cmd_backfill(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    now = datetime.now(timezone.utc)
    since_dt = now - timedelta(days=args.days)
    print(f"[backfill] Pulling last {args.days} days ({localtime.local_day(since_dt.isoformat())} -> {localtime.today()})...")
    run_all_syncs(db, config, since_dt=since_dt, until_dt=None, update_watermark=True)
    materialize_all_transcript_files(
        db, config.get("storage", {}).get("transcripts_dir", "data/transcripts")
    )
    print("\n[backfill] Fetch complete! Run hands-free processing with:\n  python app.py auto --no-sync")


def cmd_status(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    print(yaml.safe_dump(db.get_status_summary(), sort_keys=False))
    auto_skipped = db.get_auto_skipped_transcripts(limit=10)
    if auto_skipped:
        print("Recent auto-skipped meeting Docs:")
        for tr in auto_skipped:
            print(f"  - {tr['title']} ({tr['file_id']}) -> {tr['skip_reason']}")


def cmd_undo(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    restored = db.restore_latest_backup()
    print(f"[undo] Restored from: {restored}" if restored else "[undo] No backups found.")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Google Workspace Daily Briefing & Task Memory CLI"
    )
    parser.add_argument("--config", default="config.yaml", help="Path to config.yaml")
    sub = parser.add_subparsers(dest="command", required=True)

    p_auto = sub.add_parser("auto", help="Hands-free sync -> LLM extract & briefing -> apply")
    p_auto.add_argument("--no-sync", action="store_true")
    p_auto.add_argument("--skip-transcripts", action="store_true")
    p_auto.add_argument("--max-transcripts", type=int, default=None)
    p_auto.add_argument("--from-date", default=None, help="YYYY-MM-DD")
    p_auto.add_argument("--to-date", default=None, help="YYYY-MM-DD")
    p_auto.add_argument("--dry-run", action="store_true")
    p_auto.add_argument("--allow-unaccounted", action="store_true")
    p_auto.add_argument("--force-dup", action="store_true")
    p_auto.set_defaults(func=cmd_auto)

    p_ls = sub.add_parser("list-spaces", help="List Google Chat Spaces to copy into config.yaml")
    p_ls.add_argument("--live", action="store_true", help="Query Google Chat API live")
    p_ls.set_defaults(func=cmd_list_spaces)

    p_cl = sub.add_parser("close", help="Mark tasks completed or cancelled from CLI")
    p_cl.add_argument("task_ids", nargs="*", help="Task IDs (e.g. T-043 T-044)")
    p_cl.add_argument("--all-suggested", action="store_true", help="Close all suggested_done tasks")
    p_cl.add_argument("--cancel", action="store_true", help="Mark cancelled instead of completed")
    p_cl.add_argument("--outcome", default="Confirmed via CLI")
    p_cl.set_defaults(func=cmd_close)

    p_rs = sub.add_parser(
        "reset-tasks",
        help="Safely rebuild tasks using new projects/channels rules (keeps all fetched data & extracted transcripts)",
    )
    p_rs.add_argument("--yes", action="store_true", help="Skip confirmation prompt")
    p_rs.set_defaults(func=cmd_reset_tasks)

    p_day = sub.add_parser("daily", help="Interactive copy-paste workflow")
    p_day.add_argument("--no-sync", action="store_true")
    p_day.add_argument("--skip-transcripts", action="store_true")
    p_day.add_argument("--no-copy", action="store_true")
    p_day.add_argument("--from-date", default=None)
    p_day.add_argument("--to-date", default=None)
    p_day.add_argument("--allow-unaccounted", action="store_true")
    p_day.add_argument("--force-dup", action="store_true")
    p_day.set_defaults(func=cmd_daily)

    p_exp = sub.add_parser("export", help="Export daily prompt bundle")
    p_exp.add_argument("--no-sync", action="store_true")
    p_exp.add_argument("--no-copy", action="store_true")
    p_exp.add_argument("--from-date", default=None)
    p_exp.add_argument("--to-date", default=None)
    p_exp.set_defaults(func=cmd_export)

    p_app = sub.add_parser("apply", help="Apply patch.yaml from clipboard/file")
    p_app.add_argument("--file", default=None)
    p_app.add_argument("--dry-run", action="store_true")
    p_app.add_argument("--allow-unaccounted", action="store_true")
    p_app.add_argument("--force-dup", action="store_true")
    p_app.set_defaults(func=cmd_apply)

    p_etr = sub.add_parser("export-transcript", help="Export pending or specific transcript")
    p_etr.add_argument("--file-id", default=None)
    p_etr.add_argument("--from-date", default=None)
    p_etr.add_argument("--to-date", default=None)
    p_etr.add_argument("--no-copy", action="store_true")
    p_etr.set_defaults(func=cmd_export_transcript)

    p_atr = sub.add_parser("apply-transcript", help="Save AI transcript extraction YAML")
    p_atr.add_argument("--file", default=None)
    p_atr.set_defaults(func=cmd_apply_transcript)

    p_str = sub.add_parser("skip-transcript", help="Skip a pending transcript")
    p_str.add_argument("--file-id", default=None)
    p_str.set_defaults(func=cmd_skip_transcript)

    p_rtr = sub.add_parser("recheck-transcripts", help="Auto-skip empty/excluded pending transcripts")
    p_rtr.set_defaults(func=cmd_recheck_transcripts)

    p_bf = sub.add_parser("backfill", help="Pull past N days & save transcript .md files")
    p_bf.add_argument("--days", type=int, default=30)
    p_bf.set_defaults(func=cmd_backfill)

    p_st = sub.add_parser("status", help="Show DB counts, active tasks by project, and skipped Docs")
    p_st.set_defaults(func=cmd_status)

    p_un = sub.add_parser("undo", help="Rollback DB to the snapshot before the last `apply`")
    p_un.set_defaults(func=cmd_undo)

    args = parser.parse_args()
    config = load_config(args.config)
    db = get_db(config)
    try:
        args.func(args, config, db)
    except (ValueError, RuntimeError, FileNotFoundError) as exc:
        print(f"[error] {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
