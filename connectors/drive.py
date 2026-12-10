from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from googleapiclient.errors import HttpError

from connectors.rate_limit import QuotaPacer, execute_with_retry
from core import localtime
from core.db import WorkspaceDB

DOC_MIME = "application/vnd.google-apps.document"

_BOILERPLATE_SUBSTRINGS = (
    "a summary wasn't produced for this meeting",
    "details weren't produced for this meeting",
    "you should review gemini's notes",
    "how is the quality of these specific notes",
    "this editable transcript was computer generated",
    "this call is lpa transcribe",
    "transcription ended after",
    "visit the help center for troubleshooting",
    "if the meeting was transcribed, you can review",
    "notes by gemini",
    "take a short survey to let us know",
)

_BOILERPLATE_EXACT_LINES = {
    "invited",
    "attachments",
    "meeting records",
    "summary",
    "details",
    "suggested next steps",
    "notes",
    "transcript",
    "tab: notes",
    "tab: transcript",
}


def safe_filename(name: str, max_len: int = 70) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", name)
    cleaned = re.sub(r"\s+", "_", cleaned).strip("._ ")
    return (cleaned[:max_len].rstrip("._") or "untitled")


def save_transcript_markdown_file(
    transcripts_dir: str | Path,
    *,
    file_id: str,
    title: str,
    modified_time: str,
    raw_markdown: str,
) -> Path:
    out_dir = Path(transcripts_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    date_prefix = modified_time[:10] if len(modified_time) >= 10 else "undated"
    fname = f"{date_prefix}_{safe_filename(title)}_{file_id[:8]}.md"
    out_path = out_dir / fname
    content = (
        f"---\n"
        f'title: "{title.replace(chr(34), chr(39))}"\n'
        f'file_id: "{file_id}"\n'
        f'modified_time: "{modified_time}"\n'
        f"---\n\n"
        f"{raw_markdown.strip()}\n"
    )
    out_path.write_text(content, encoding="utf-8")
    return out_path


def materialize_all_transcript_files(db: WorkspaceDB, transcripts_dir: str | Path) -> int:
    """Ensures every transcript in SQLite also exists as a readable .md file on disk."""
    with db.connect() as conn:
        rows = conn.execute(
            "SELECT file_id, title, modified_time, raw_markdown FROM transcripts"
        ).fetchall()
    out_dir = Path(transcripts_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    written = 0
    for r in rows:
        date_prefix = r["modified_time"][:10] if len(r["modified_time"]) >= 10 else "undated"
        expected = out_dir / f"{date_prefix}_{safe_filename(r['title'])}_{r['file_id'][:8]}.md"
        if not expected.exists():
            save_transcript_markdown_file(
                out_dir,
                file_id=r["file_id"],
                title=r["title"],
                modified_time=r["modified_time"],
                raw_markdown=r["raw_markdown"],
            )
            written += 1
    return written


def is_excluded_title(title: str, excluded: list[str]) -> bool:
    t = title.lower()
    return any(ex.lower() in t for ex in excluded if ex)


def classify_transcript_quality(
    title: str, markdown: str, *, min_substantive_chars: int = 80
) -> tuple[str, str]:
    lower = markdown.lower()
    unsupported_lang = (
        "wasn't produced for this meeting" in lower
        or "enough conversation in a supported language" in lower
    )
    dur_match = re.search(r"transcription ended after\s+(\d{2}:\d{2}:\d{2})", lower)
    duration = dur_match.group(1) if dur_match else None
    base_title = re.split(r"\s+[–-]\s+\d{4}/\d{2}/\d{2}", title)[0].strip().lower()

    substantive_lines: list[str] = []
    for raw_line in markdown.splitlines():
        line = re.sub(r"^#+\s*", "", raw_line).strip()
        if not line or re.fullmatch(r"[-*_]{3,}", line):
            continue
        if re.fullmatch(r"\d{1,2}:\d{2}(:\d{2})?", line):
            continue
        low = line.lower()
        if low in _BOILERPLATE_EXACT_LINES:
            continue
        if base_title and low in (
            base_title,
            f"{base_title} - transcript",
            f"{base_title} – transcript",
        ):
            continue
        if any(bp in low for bp in _BOILERPLATE_SUBSTRINGS):
            continue
        substantive_lines.append(line)

    char_count = len(" ".join(substantive_lines).strip())
    if char_count < min_substantive_chars:
        if unsupported_lang and duration:
            reason = (
                f"No usable notes/transcript: unsupported language or too little speech "
                f"(ended after {duration})"
            )
        elif unsupported_lang:
            reason = "No usable notes/transcript: unsupported language or insufficient conversation"
        elif duration:
            reason = f"Silent or aborted call (ended after {duration}, {char_count} chars)"
        else:
            reason = f"No substantive meeting content ({char_count} chars after boilerplate)"
        return "auto_skipped", reason

    if unsupported_lang:
        return (
            "pending_extraction",
            "Gemini summary unavailable, but Transcript/Notes tab has real dialogue",
        )
    return "pending_extraction", ""


def _inline_text(element: dict[str, Any]) -> str:
    person = (element.get("person") or {}).get("personProperties") or {}
    link = (element.get("richLink") or {}).get("richLinkProperties") or {}
    day = (element.get("dateElement") or {}).get("dateElementProperties") or {}
    return (
        (element.get("textRun") or {}).get("content")
        or person.get("name")
        or person.get("email")
        or link.get("title")
        or day.get("displayText")
        or ""
    )


def _render_structural_elements(elements: list[dict[str, Any]]) -> str:
    lines: list[str] = []
    for el in elements:
        if "paragraph" in el:
            para = el["paragraph"]
            style = (para.get("paragraphStyle") or {}).get("namedStyleType", "")
            bullet = para.get("bullet")
            text = "".join(_inline_text(pe) for pe in para.get("elements") or []).rstrip("\n")
            if not text.strip():
                lines.append("")
                continue

            heading_map = {
                "TITLE": "# ",
                "SUBTITLE": "## ",
                "HEADING_1": "# ",
                "HEADING_2": "## ",
                "HEADING_3": "### ",
                "HEADING_4": "#### ",
            }
            if style in heading_map:
                lines.append(f"{heading_map[style]}{text.strip()}")
            elif bullet is not None:
                nesting = int(bullet.get("nestingLevel", 0))
                lines.append(f"{'  ' * nesting}- {text.strip()}")
            else:
                lines.append(text)

        elif "table" in el:
            rows = el["table"].get("tableRows") or []
            md_rows: list[list[str]] = []
            for row in rows:
                cells_out: list[str] = []
                for cell in row.get("tableCells") or []:
                    cell_text = _render_structural_elements(cell.get("content") or [])
                    compact = re.sub(r"\s+", " ", cell_text).strip().replace("|", "\\|")
                    cells_out.append(compact)
                md_rows.append(cells_out)
            if md_rows:
                col_cnt = max(len(r) for r in md_rows)
                for idx, r in enumerate(md_rows):
                    padded = r + [""] * (col_cnt - len(r))
                    lines.append("| " + " | ".join(padded) + " |")
                    if idx == 0:
                        lines.append("| " + " | ".join(["---"] * col_cnt) + " |")
                lines.append("")

    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def _flatten_tabs(tabs: list[dict[str, Any]]) -> list[tuple[str, dict[str, Any]]]:
    flat: list[tuple[str, dict[str, Any]]] = []
    for tab in tabs:
        title = (tab.get("tabProperties") or {}).get("title") or "Untitled Tab"
        if tab.get("documentTab"):
            flat.append((title, tab["documentTab"]))
        if tab.get("childTabs"):
            flat.extend(_flatten_tabs(tab["childTabs"]))
    return flat


def _export_doc_as_markdown(
    drive_service: Any,
    docs_service: Any | None,
    drive_pacer: QuotaPacer,
    docs_pacer: QuotaPacer,
    file_id: str,
) -> str:
    single_tab_fallback = ""
    if docs_service is not None:
        try:
            doc = execute_with_retry(
                lambda: docs_service.documents()
                .get(documentId=file_id, includeTabsContent=True)
                .execute(),
                pacer=docs_pacer,
                cost=1,
                label="docs",
            )
            tabs = _flatten_tabs(doc.get("tabs") or [])
            if len(tabs) > 1:
                sections: list[str] = []
                for tab_title, doc_tab in tabs:
                    body = (doc_tab.get("body") or {}).get("content") or []
                    rendered = _render_structural_elements(body)
                    if rendered:
                        sections.append(f"# TAB: {tab_title}\n\n{rendered}")
                if sections:
                    return "\n\n---\n\n".join(sections)
            elif len(tabs) == 1:
                body = (tabs[0][1].get("body") or {}).get("content") or []
                single_tab_fallback = _render_structural_elements(body)
        except HttpError:
            pass

    try:
        raw = execute_with_retry(
            lambda: drive_service.files()
            .export(fileId=file_id, mimeType="text/markdown")
            .execute(),
            pacer=drive_pacer,
            cost=1,
            label="drive",
        )
        return raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
    except HttpError as exc:
        if single_tab_fallback and getattr(exc.resp, "status", None) in (403, 413):
            return single_tab_fallback
        raise


def _format_when(value: str) -> str:
    raw = (value or "").strip()
    if not raw:
        return ""
    if len(raw) == 10:
        return raw
    try:
        return localtime.local_minute(raw)
    except ValueError:
        return raw[:10]


def _describe_doc(
    doc_id: str,
    title: str = "",
    *,
    cal_info: dict[str, str] | None = None,
    modified_time: str = "",
) -> str:
    info = cal_info or {}
    doc_title = (title or info.get("doc_title") or "").strip()
    event_title = (info.get("event_title") or "").strip()
    when = _format_when(info.get("event_start") or modified_time)

    name = doc_title or event_title or doc_id
    parts: list[str] = []
    if when:
        parts.append(f"[{when}]")
    parts.append(f'"{name}"')
    if event_title and event_title.lower() not in name.lower():
        parts.append(f'from event "{event_title}"')
    parts.append(f"({doc_id})")
    return " ".join(parts)


def sync_drive_transcripts(
    drive_service: Any,
    docs_service: Any | None,
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    calendar_doc_meta: dict[str, dict[str, str]] | None = None,
    since_dt: datetime | None = None,
    update_watermark: bool = True,
) -> dict[str, int]:
    cfg = config.get("drive_transcripts", {})
    if not cfg.get("enabled", True):
        return {
            "inserted": 0, "updated": 0, "unchanged": 0,
            "auto_skipped": 0, "inaccessible": 0,
        }

    now = datetime.now(timezone.utc)
    explicit_since = since_dt is not None
    if since_dt is None:
        saved = db.get_sync_value("last_sync_drive")
        since_dt = (
            datetime.fromisoformat(saved) - timedelta(hours=1)
            if saved
            else now - timedelta(days=7)
        )
    else:
        saved = None

    since_iso = since_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    # Sharing a Drive doc or delayed Gemini processing does not always update modifiedTime
    # past the last watermark; look back 3 days for docs not yet saved in transcripts.
    if not explicit_since and saved:
        catchup_dt = min(since_dt, now - timedelta(days=3))
        catchup_iso = catchup_dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    else:
        catchup_iso = since_iso
    excluded_titles: list[str] = list(cfg.get("exclude_title_keywords") or [])
    min_chars = int(cfg.get("min_substantive_chars", 80))
    transcripts_dir = config.get("storage", {}).get("transcripts_dir", "data/transcripts")

    drive_pacer = QuotaPacer(600, min_interval_sec=0.05, label="drive")
    docs_pacer = QuotaPacer(240, min_interval_sec=0.1, label="docs")

    candidates: dict[str, dict[str, str]] = {}
    inaccessible_notices: list[str] = []
    read_failed = False

    def _query_drive(q: str) -> None:
        page_token: str | None = None
        while True:
            resp = execute_with_retry(
                lambda pt=page_token: drive_service.files()
                .list(
                    q=q,
                    fields="nextPageToken, files(id, name, mimeType, modifiedTime)",
                    pageSize=100,
                    supportsAllDrives=True,
                    includeItemsFromAllDrives=True,
                    pageToken=pt,
                )
                .execute(),
                pacer=drive_pacer,
                cost=1,
                label="drive",
            )
            for f in resp.get("files", []):
                candidates[f["id"]] = f
            page_token = resp.get("nextPageToken")
            if not page_token:
                break

    for folder_id in cfg.get("folder_ids") or []:
        fid = str(folder_id).strip()
        if fid:
            _query_drive(
                f"'{fid}' in parents and mimeType = '{DOC_MIME}' "
                f"and trashed = false and modifiedTime >= '{catchup_iso}'"
            )

    keywords = [str(k).strip() for k in (cfg.get("title_keywords") or []) if str(k).strip()]
    if keywords:
        kw_expr = " or ".join(
            f"name contains '{k.replace(chr(39), '')}'" for k in keywords
        )
        _query_drive(
            f"({kw_expr}) and mimeType = '{DOC_MIME}' "
            f"and trashed = false and modifiedTime >= '{catchup_iso}'"
        )

    if cfg.get("include_calendar_attachments", True) and calendar_doc_meta:
        ordered_docs = sorted(
            calendar_doc_meta.items(),
            key=lambda kv: kv[1].get("event_start", ""),
            reverse=True,
        )
        for doc_id, cal_info in ordered_docs:
            if doc_id in candidates:
                continue
            desc = _describe_doc(doc_id, cal_info=cal_info)
            try:
                meta = execute_with_retry(
                    lambda did=doc_id: drive_service.files()
                    .get(
                        fileId=did,
                        fields="id, name, mimeType, modifiedTime, trashed",
                        supportsAllDrives=True,
                    )
                    .execute(),
                    pacer=drive_pacer,
                    cost=1,
                    label="drive",
                )
                mtime = meta.get("modifiedTime", "")
                recently_modified = mtime >= since_iso
                late_shared_missing = (
                    db.get_transcript_modified_time(doc_id) is None and mtime >= catchup_iso
                )
                if (
                    not meta.get("trashed")
                    and meta.get("mimeType") == DOC_MIME
                    and (recently_modified or late_shared_missing)
                ):
                    candidates[doc_id] = meta
            except HttpError as exc:
                status = getattr(exc.resp, "status", None)
                if status in (403, 404):
                    inaccessible_notices.append(
                        f"{desc}: not shared with your account or deleted (HTTP {status})"
                    )
                else:
                    read_failed = True
                    print(f"       [drive] ERROR checking Calendar Doc {desc}: {exc}")

    stats: dict[str, Any] = {
        "inserted": 0, "updated": 0, "unchanged": 0,
        "auto_skipped": 0, "inaccessible": len(inaccessible_notices),
    }
    auto_skipped_notices: list[str] = []

    for file_id, meta in candidates.items():
        title = meta.get("name", "Untitled Doc")
        modified_time = meta.get("modifiedTime", "")
        cal_info = (calendar_doc_meta or {}).get(file_id)
        desc = _describe_doc(file_id, title, cal_info=cal_info, modified_time=modified_time)

        if is_excluded_title(title, excluded_titles):
            continue
        if db.get_transcript_modified_time(file_id) == modified_time:
            stats["unchanged"] += 1
            continue

        try:
            markdown = _export_doc_as_markdown(
                drive_service, docs_service, drive_pacer, docs_pacer, file_id
            )
        except HttpError as exc:
            status = getattr(exc.resp, "status", None)
            if status in (403, 404):
                inaccessible_notices.append(f"{desc}: export blocked (HTTP {status})")
                stats["inaccessible"] += 1
            else:
                read_failed = True
                print(f"       [drive] ERROR exporting {desc}: {exc}")
            continue

        save_transcript_markdown_file(
            transcripts_dir,
            file_id=file_id,
            title=title,
            modified_time=modified_time,
            raw_markdown=markdown,
        )

        initial_status, reason = classify_transcript_quality(
            title, markdown, min_substantive_chars=min_chars
        )
        res = db.upsert_transcript(
            file_id,
            title,
            modified_time,
            markdown,
            initial_status=initial_status,
            skip_reason=reason,
        )
        stats[res] += 1
        if initial_status == "auto_skipped":
            stats["auto_skipped"] += 1
            auto_skipped_notices.append(f"skipped {desc}: {reason}")

    # Advancing past a failed read would lose its document for good.
    if update_watermark and not read_failed:
        db.set_sync_value("last_sync_drive", now.replace(microsecond=0).isoformat())

    stats["complete"] = not read_failed

    if inaccessible_notices:
        print(
            f"       [drive] Info: {len(inaccessible_notices)} Calendar-linked Doc(s) could not be read "
            "(expected if not shared with you or deleted):"
        )
        for line in inaccessible_notices:
            print(f"               - {line}")

    if auto_skipped_notices:
        print(
            f"       [drive] Info: Auto-skipped {len(auto_skipped_notices)} empty/untranscribed meeting Doc(s) "
            "(normal for silent, brief, or unsupported-language calls; full .md is still saved in data/transcripts/):"
        )
        for line in auto_skipped_notices:
            print(f"               - {line}")

    return stats
