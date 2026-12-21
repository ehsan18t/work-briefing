from __future__ import annotations

import json
import re
import time
from datetime import date, timedelta, tzinfo
from hashlib import sha256
from typing import Any, Callable

import yaml

from core import localtime
from core.db import WorkspaceDB
from core.groups import estimate_tokens
from core.prompts import TRANSCRIPT_EXTRACTION_PROMPT

LIST_FIELDS = ("decisions", "my_action_items", "waiting_on_others", "open_questions")
OVERLAP_LINES = 8
_SPEAKER_RE = re.compile(r"^\W{0,4}[A-Z][\w.' -]{1,40}\W{0,4}:")


class TranscriptError(ValueError):
    pass


def split_transcript(markdown: str, max_tokens: int) -> list[str]:
    if estimate_tokens(markdown) <= max_tokens:
        return [markdown]
    lines = markdown.splitlines()
    parts: list[str] = []
    start = 0
    while start < len(lines):
        end, used, turn = start, 0, None
        while end < len(lines):
            cost = estimate_tokens(lines[end]) + 1
            if end > start and used + cost > max_tokens:
                break
            used += cost
            if end > start and _SPEAKER_RE.match(lines[end]):
                turn = end
            end += 1
        if end < len(lines) and turn is not None and turn - start > (end - start) // 2:
            end = turn
        parts.append("\n".join(lines[start:end]))
        if end >= len(lines):
            break
        start = end - OVERLAP_LINES if end - OVERLAP_LINES > start else end
    return parts


def _format_projects(projects: list[dict[str, Any]] | None) -> str:
    if not projects:
        return "(none configured)"
    lines = []
    for p in projects:
        name = str(p.get("name") or "").strip()
        short = str(p.get("shorthand") or "").strip()
        kw = [str(k).strip() for k in (p.get("keywords") or []) if str(k).strip()]
        head = f"{name} ({short})" if short else name
        lines.append(f"- {head}" + (f": {', '.join(kw)}" if kw else ""))
    return "\n".join(lines) or "(none configured)"


def build_transcript_prompt(
    target: dict[str, Any],
    user: dict[str, Any],
    body: str,
    projects: list[dict[str, Any]] | None = None,
    *,
    zone: tzinfo | None = None,
) -> str:
    # The title carries the meeting's own time. A doc is often edited days later.
    stamp = re.search(r"(\d{4})/(\d{2})/(\d{2})", target["title"])
    if stamp:
        day = date(*map(int, stamp.groups()))
    elif zone is not None:
        day = localtime.parse_iso(target["modified_time"]).astimezone(zone).date()
    else:
        day = localtime.to_local(target["modified_time"]).date()
    header = TRANSCRIPT_EXTRACTION_PROMPT.format(
        user_name=user.get("name", ""),
        user_aliases=", ".join(user.get("aliases", [])),
        user_email=user.get("email", ""),
        projects=_format_projects(projects),
        file_id=target["file_id"],
        title=target["title"],
        meeting_day=f"{day:%A %Y-%m-%d}",
        days=", ".join(f"{day + timedelta(days=n):%a %Y-%m-%d}" for n in range(15)),
    )
    return f"{header}\n{body}\n"


def _has_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _check_date(value: Any, label: str) -> None:
    # YAML parses unquoted dates into date objects.
    if type(value) is date:
        return
    if isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        try:
            date.fromisoformat(value)
            return
        except ValueError:
            pass
    raise TranscriptError(f"'{label}' must be a valid YYYY-MM-DD date.")


def extraction_body(raw_text: str) -> str:
    if not isinstance(raw_text, str):
        raise TranscriptError("Transcript extraction must be YAML text.")
    blocks = re.findall(r"```[^\n]*\n(.*?)```", raw_text.replace("\r\n", "\n"), flags=re.DOTALL)
    return next((b for b in reversed(blocks) if re.search(r"^file_id\s*:", b, re.M)), raw_text)


def parse_extraction(raw_text: str, expected_id: str | None = None) -> tuple[str, dict[str, Any]]:
    body = extraction_body(raw_text)
    try:
        data = yaml.safe_load(body)
    except (yaml.YAMLError, ValueError) as exc:
        raise TranscriptError(f"Invalid transcript YAML:\n{exc}") from exc
    if not isinstance(data, dict) or not _has_text(data.get("file_id")):
        raise TranscriptError("Transcript extraction must be a YAML mapping with a nonblank 'file_id' string.")
    file_id = data["file_id"].strip()
    if expected_id and file_id != expected_id:
        raise TranscriptError(f"Returned file_id '{file_id}', expected '{expected_id}'.")
    if not _has_text(data.get("summary")):
        raise TranscriptError("'summary' must be nonblank text, even when there is nothing to extract.")
    # Older replies can omit title/date, but never infer a missing result section.
    if "meeting_title" in data and not _has_text(data["meeting_title"]):
        raise TranscriptError("'meeting_title' must be nonblank text.")
    if "meeting_date" in data:
        _check_date(data["meeting_date"], "meeting_date")
    for name in LIST_FIELDS:
        if not isinstance(data.get(name), list):
            raise TranscriptError(f"Include '{name}' as a list, using [] when empty.")
        for index, entry in enumerate(data[name]):
            label = f"{name}[{index}]"
            if name in ("decisions", "open_questions"):
                if not _has_text(entry):
                    raise TranscriptError(f"'{label}' must be nonblank text.")
                continue
            key = "task" if name == "my_action_items" else "item"
            if not isinstance(entry, dict) or not _has_text(entry.get(key)):
                raise TranscriptError(f"'{label}' must be a mapping with nonblank '{key}' text.")
            for field in ("owner", "requester", "quote"):
                if field in entry and not isinstance(entry[field], str):
                    raise TranscriptError(f"'{label}.{field}' must be text.")
            if entry.get("due") is not None:
                _check_date(entry["due"], f"{label}.due")
    return file_id, data


def dump_extraction(data: dict[str, Any]) -> str:
    return yaml.safe_dump(data, sort_keys=False, allow_unicode=True, width=1000)


def merge_extractions(parts: list[dict[str, Any]]) -> dict[str, Any]:
    if len(parts) == 1:
        return parts[0]
    merged = dict(parts[0])
    for name in LIST_FIELDS:
        seen: dict[str, Any] = {}
        for part in parts:
            for entry in part[name]:
                # Overlapping parts repeat an entry word for word.
                seen.setdefault(str(entry).strip().lower(), entry)
        merged[name] = list(seen.values())
    merged["summary"] = " ".join(str(p.get("summary") or "").strip() for p in parts).strip()
    return merged


# One replaceable row per interrupted file. Keep a usable prefix even when
# unusually large replies would exceed the checkpoint budget.
_MAX_CHECKPOINT_BYTES = 512 * 1024


def _digest(values: list[Any]) -> str:
    return sha256(json.dumps(values, ensure_ascii=False).encode()).hexdigest()


def _resume(raw: str | None, identity: str, count: int, file_id: str) -> list[dict[str, Any]]:
    if not isinstance(raw, str) or len(raw.encode()) > _MAX_CHECKPOINT_BYTES:
        return []
    try:
        saved = json.loads(raw)
        if isinstance(saved, dict):
            stamp = saved.get("overflow")
            if type(stamp) is not int or stamp <= 0:
                return []
            identity = _digest([identity, stamp])
            saved = saved.get("checkpoint")
        if not isinstance(saved, list) or len(saved) != 2:
            return []
        digest, parts = saved
        if not isinstance(parts, list) or not 0 < len(parts) < count:
            return []
        if digest != _digest([identity, parts]):
            return []
        return [parse_extraction(part, file_id)[1] for part in parts]
    except (ValueError, RecursionError):
        return []


def _checkpoint(identity: str, prefix: list[str]) -> tuple[str, bool]:
    value = json.dumps([_digest([identity, prefix]), prefix], ensure_ascii=False)
    if len(value.encode()) <= _MAX_CHECKPOINT_BYTES:
        return value, False

    # This suffix needs one uninterrupted run. Rotate behind other files while
    # preserving as much of the validated prefix as fits beside the marker.
    attempted = time.time_ns()
    marked = _digest([identity, attempted])
    while prefix:
        prefix.pop()
        payload = [_digest([marked, prefix]), prefix]
        value = json.dumps({"overflow": attempted, "checkpoint": payload}, ensure_ascii=False)
        if len(value.encode()) <= _MAX_CHECKPOINT_BYTES:
            return value, True
    return json.dumps({"overflow": attempted}), True


def _part_yaml(data: dict[str, Any]) -> str:
    # Only persist extraction fields, never trailing model commentary or extra keys.
    fields = ("file_id", "meeting_title", "meeting_date", "summary", *LIST_FIELDS)
    part = {k: data[k] for k in fields if k in data}
    for name in ("my_action_items", "waiting_on_others"):
        key = "task" if name == "my_action_items" else "item"
        allowed = (key, "owner", "requester", "quote", "due")
        part[name] = [{k: v for k, v in entry.items() if k in allowed} for entry in data[name]]
    return dump_extraction(part)


def extract_transcript(
    target: dict[str, Any],
    user: dict[str, Any],
    *,
    max_tokens: int,
    retries: int,
    generate: Callable[[list[tuple[str, str]]], str],
    projects: list[dict[str, Any]] | None = None,
    db: WorkspaceDB | None = None,
) -> str:
    bodies = split_transcript(target["raw_markdown"], max_tokens)
    results: list[dict[str, Any]] = []
    checkpoint = db if len(bodies) > 1 else None
    if checkpoint is not None:
        identity = _digest([
            "v1", target["file_id"], target["modified_time"], target["raw_markdown"],
            build_transcript_prompt(target, user, "", projects), max_tokens, bodies,
        ])
        results = _resume(checkpoint.get_transcript_parts(target["file_id"]), identity, len(bodies), target["file_id"])
        prefix = [_part_yaml(part) for part in results]
    for body in bodies[len(results):]:
        messages = [("user", build_transcript_prompt(target, user, body, projects=projects))]
        for attempt in range(retries + 1):
            reply = generate(messages)
            try:
                results.append(parse_extraction(reply, target["file_id"])[1])
                break
            except TranscriptError as exc:
                if attempt == retries:
                    raise
                messages = [
                    messages[0],
                    ("model", reply or "(empty reply)"),
                    ("user", f"Invalid:\n{exc}\n\nOutput only the corrected fenced yaml block."),
                ]
        if checkpoint is not None and len(results) < len(bodies):
            prefix.append(_part_yaml(results[-1]))
            value, overflow = _checkpoint(identity, prefix)
            if not checkpoint.save_transcript_parts(target, value):
                raise TranscriptError("Transcript changed during extraction.")
            if overflow:
                checkpoint = None  # Complete this run in memory; never save a gap.
    return dump_extraction(merge_extractions(results))
