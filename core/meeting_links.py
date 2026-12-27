"""Deterministic linking between Google Calendar recurring series and Drive transcripts.

Mirrors the canonical series identity and title normalization helpers in
`worker/src/agenda_notes.ts` and `worker/src/meeting_context.ts` so Python and
the Worker compute byte-identical series keys across split recurrences and
account-switch `calendar_epoch` prefixes.
"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any

import yaml

from core.db import WorkspaceDB

_SPLIT_SERIES_RE = re.compile(r"_R\d{8}T\d{6}Z?$", re.IGNORECASE)
_TITLE_DATE_SUFFIX_RE = re.compile(
    r"\s*[–—-]\s*\d{4}[/-]\d{2}[/-]\d{2}"
    r"(?:\s+\d{2}:\d{2}(?::\d{2})?)?"
    r"(?:\s+GMT[+-]\d{2}:?\d{2})?"
    r"(?:\s*[–—-]\s*Notes by Gemini)?\s*$",
    re.IGNORECASE,
)
_NOTES_BY_GEMINI_RE = re.compile(r"\s*[–—-]\s*Notes by Gemini\s*$", re.IGNORECASE)
_TITLE_DATE_STAMP_RE = re.compile(r"\b\d{4}[-/]\d{2}[-/]\d{2}(?=\b|T\d)")
_DOC_ID_RE = re.compile(r"^[\w-]+$")
_ISO_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def base_series_id(thread_id: str | None) -> str:
    """Strip Google Calendar's split-recurrence suffix (`_R20261207T110000Z?`)."""
    return _SPLIT_SERIES_RE.sub("", (thread_id or "").strip())


def canonical_series_key(thread_id: str | None, container: str | None) -> str:
    """Canonical scoped calendar series key matching Worker TS `canonicalSeriesKey()`."""
    base = base_series_id(thread_id)
    if not base:
        return ""
    if base.startswith("calendar@"):
        return base
    cal = (container or "").strip() or "primary"
    return f"{cal}|{base}"


def strip_meeting_title_suffix(title: str | None) -> str:
    """Remove Google Meet's trailing date/timestamp and 'Notes by Gemini' suffix."""
    text = _TITLE_DATE_SUFFIX_RE.sub("", title or "")
    text = _NOTES_BY_GEMINI_RE.sub("", text)
    return text.strip()


def normalize_meeting_title(title: str | None) -> str:
    """Canonical comparison key matching JS `stripMeetingTitleSuffix(title).toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim()`."""
    stripped = strip_meeting_title_suffix(title).lower()
    cleaned = "".join(c if unicodedata.category(c)[0] in ("L", "N") else " " for c in stripped)
    return " ".join(cleaned.split())


def title_date_stamps(title: str | None) -> list[str]:
    """Return normalized `YYYY-MM-DD` date stamps found in a document title."""
    return [m.replace("/", "-") for m in _TITLE_DATE_STAMP_RE.findall(title or "")]


def title_date_matches_day(title: str | None, day: str, utc_day: str = "") -> bool:
    """True if title has no date stamp, or a single date stamp matching `day` or `utc_day`."""
    stamps = title_date_stamps(title)
    if not stamps:
        return True
    if len(stamps) != 1:
        return False
    return stamps[0] == day or (bool(utc_day) and stamps[0] == utc_day)


def _valid_iso_day(value: Any) -> str:
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if not _ISO_DAY_RE.fullmatch(text) or text.startswith("0000-"):
        return ""
    try:
        date.fromisoformat(text)
    except ValueError:
        return ""
    return text


def _transcript_date(title: str, extracted_yaml: str | None) -> str:
    """Extract the occurrence day (`YYYY-MM-DD`) from extracted YAML or title date stamp."""
    if extracted_yaml and extracted_yaml.strip():
        trimmed = extracted_yaml.strip()
        parsed: Any = None
        if trimmed.startswith("{"):
            try:
                parsed = json.loads(trimmed)
            except ValueError:
                parsed = None
        if parsed is None:
            try:
                parsed = yaml.safe_load(trimmed)
            except yaml.YAMLError:
                parsed = None
        if isinstance(parsed, dict):
            day = _valid_iso_day(parsed.get("meeting_date"))
            if day:
                return day
    stamps = title_date_stamps(title)
    if len(stamps) == 1:
        return _valid_iso_day(stamps[0])
    return ""


@dataclass(frozen=True)
class _CalOcc:
    source_key: str
    container: str
    series_key: str
    series_tag: str
    norm_title: str
    day: str
    utc_day: str
    active: bool
    attached_doc_ids: tuple[str, ...]


def link_transcripts_to_series(db: WorkspaceDB) -> dict[str, int]:
    """Idempotently link recurring-series single-occurrence transcripts to `calendar_series_id`.

    - Stamps `transcripts.calendar_series_id` ONLY for recurring-series single-occurrence docs
      (never one-offs where `base_series_id(thread_id) == ''`), via unique `attached_doc_ids`
      with title-date agreement or unambiguous pre-backfill `norm_title|date` fallback.
    - Explicitly clears `calendar_series_id = ''` if a previously stamped doc is now seen on >1
      occurrence (shared running doc), across multiple series, or uniquely on a one-off event.
    - Backfills already-synced unchanged transcripts without modifying `modified_time` or `status`.
    """
    cal_rows = db.get_raw_items("calendar")
    if not cal_rows:
        return {"linked": 0, "cleared": 0, "unchanged": 0}

    occurrences: list[_CalOcc] = []
    doc_owners: dict[str, dict[str, set[str]]] = {}
    doc_single_series: dict[str, str] = {}
    title_day_series: dict[str, set[str]] = {}

    for row in cal_rows:
        payload = row.get("payload")
        if not isinstance(payload, dict):
            continue
        source_key = str(row.get("source_key") or "")
        container = str(row.get("container") or "").strip()
        thread_id = str(row.get("thread_id") or "").strip()
        series_key = canonical_series_key(thread_id, container)
        series_tag = series_key or f"{container or 'primary'}|{source_key}"
        title = str(payload.get("title") or "")
        norm_title = normalize_meeting_title(title)
        start = str(payload.get("start") or "")
        day = start[:10]
        utc_day = str(row.get("item_timestamp") or "")[:10]
        status = str(payload.get("status") or "")
        my_rsvp = str(payload.get("my_rsvp") or "")
        active = status != "cancelled" and my_rsvp != "declined"

        raw_doc_ids = payload.get("attached_doc_ids")
        doc_ids = tuple(
            doc_id
            for doc_id in (raw_doc_ids if isinstance(raw_doc_ids, list) else [])
            if isinstance(doc_id, str) and _DOC_ID_RE.fullmatch(doc_id)
        )

        occ = _CalOcc(
            source_key=source_key,
            container=container,
            series_key=series_key,
            series_tag=series_tag,
            norm_title=norm_title,
            day=day,
            utc_day=utc_day,
            active=active,
            attached_doc_ids=doc_ids,
        )
        occurrences.append(occ)

        for doc_id in doc_ids:
            owner = doc_owners.setdefault(doc_id, {"events": set(), "series": set()})
            owner["events"].add(source_key)
            owner["series"].add(series_tag)
            doc_single_series[doc_id] = series_key

        if active and norm_title:
            for d in {day, utc_day}:
                if _ISO_DAY_RE.fullmatch(d):
                    title_day_series.setdefault(f"{norm_title}|{d}", set()).add(series_tag)

    # Identify uniquely owned docs on active recurring occurrences, and unambiguous fallback keys.
    unique_doc_to_occ: dict[str, _CalOcc] = {}
    fallback_occ_by_key: dict[str, _CalOcc] = {}

    for occ in occurrences:
        if not occ.active or not occ.series_key:
            continue
        has_unique_id = False
        for doc_id in occ.attached_doc_ids:
            owner = doc_owners[doc_id]
            if len(owner["events"]) == 1 and len(owner["series"]) == 1 and occ.source_key in owner["events"]:
                unique_doc_to_occ[doc_id] = occ
                has_unique_id = True
        if not has_unique_id and occ.norm_title:
            for d in {occ.day, occ.utc_day}:
                if not _ISO_DAY_RE.fullmatch(d):
                    continue
                key = f"{occ.norm_title}|{d}"
                competing = title_day_series.get(key)
                if competing and len(competing) == 1 and occ.series_tag in competing:
                    fallback_occ_by_key[key] = occ

    stats = {"linked": 0, "cleared": 0, "unchanged": 0}
    updates: list[tuple[str, str]] = []

    with db.connect() as conn:
        rows = conn.execute(
            "SELECT file_id, title, extracted_yaml, status, calendar_series_id FROM transcripts"
        ).fetchall()
        for tr in rows:
            file_id = str(tr["file_id"])
            title = str(tr["title"] or "")
            current = str(tr["calendar_series_id"] or "")
            status = str(tr["status"] or "")

            target: str | None = None
            owner = doc_owners.get(file_id)
            if owner is not None:
                if len(owner["events"]) > 1 or len(owner["series"]) > 1:
                    # Demote shared running docs or multi-series docs.
                    target = ""
                elif status != "auto_skipped":
                    direct_occ = unique_doc_to_occ.get(file_id)
                    if direct_occ is not None:
                        if title_date_matches_day(title, direct_occ.day, direct_occ.utc_day):
                            target = direct_occ.series_key
                    elif not doc_single_series.get(file_id):
                        # Uniquely attached to a one-off event: never belongs to a recurring series.
                        target = ""
            elif status != "auto_skipped":
                norm_title = normalize_meeting_title(title)
                t_date = _transcript_date(title, tr["extracted_yaml"])
                if norm_title and t_date:
                    fb_occ = fallback_occ_by_key.get(f"{norm_title}|{t_date}")
                    if fb_occ is not None and title_date_matches_day(title, fb_occ.day, fb_occ.utc_day):
                        target = fb_occ.series_key

            if target is None or target == current:
                stats["unchanged"] += 1
            else:
                updates.append((target, file_id))
                if target:
                    stats["linked"] += 1
                else:
                    stats["cleared"] += 1

        if updates:
            conn.executemany(
                "UPDATE transcripts SET calendar_series_id = ? WHERE file_id = ?",
                updates,
            )

    return stats
