from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from connectors.google_windows import calendar_since
from connectors.rate_limit import QuotaPacer, execute_with_retry
from core import localtime
from core.db import WorkspaceDB

_DOC_URL_RE = re.compile(r"docs\.google\.com/(?:a/[^/\s]+/)?document/(?:u/\d+/)?d/([a-zA-Z0-9_-]{15,})")


def _extract_event_time(time_obj: dict[str, str] | None) -> str:
    if not time_obj:
        return ""
    return time_obj.get("dateTime") or time_obj.get("date") or ""


def _extract_doc_links(event: dict[str, Any]) -> dict[str, str]:
    """
    Finds Google Docs IDs attached to the calendar event or linked in its description.
    Returns: {file_id: doc_title_or_empty}
    """
    docs: dict[str, str] = {}

    for att in event.get("attachments", []) or []:
        mime = att.get("mimeType", "")
        file_id = att.get("fileId", "")
        file_url = att.get("fileUrl", "")
        title = (att.get("title") or "").strip()

        if not file_id and file_url:
            m = _DOC_URL_RE.search(file_url)
            if m:
                file_id = m.group(1)

        if file_id and (
            mime == "application/vnd.google-apps.document"
            or bool(_DOC_URL_RE.search(file_url))
        ):
            if file_id not in docs or (title and not docs[file_id]):
                docs[file_id] = title

    description = event.get("description", "") or ""
    for match in _DOC_URL_RE.findall(description):
        docs.setdefault(match, "")

    return docs


_MAX_ATTENDEE_RECORDS = 30


def _summarize_attendees(
    attendees: list[dict[str, Any]], user_email: str
) -> tuple[str, list[str], list[dict[str, Any]], int]:
    my_status = "organizer_or_unknown"
    summary: list[str] = []
    records: list[dict[str, Any]] = []
    non_resource_count = 0
    user_email_lower = user_email.lower()

    for a in attendees:
        email = str(a.get("email") or "").strip()
        email_lower = email.lower()
        name = str(a.get("displayName") or "").strip() or email
        resp = str(a.get("responseStatus") or "needsAction")
        is_self = bool(a.get("self")) or (bool(user_email_lower) and email_lower == user_email_lower)
        if is_self:
            my_status = resp
        if not a.get("resource"):
            summary.append(f"{name} ({resp})")
            non_resource_count += 1
            if len(records) < _MAX_ATTENDEE_RECORDS:
                rec: dict[str, Any] = {"name": name, "email": email_lower, "status": resp}
                if is_self:
                    rec["self"] = True
                records.append(rec)

    if len(summary) > 12:
        summary = summary[:10] + [f"... +{len(summary) - 10} more"]
    return my_status, summary, records, non_resource_count


def sync_calendar(
    service: Any,
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    since_dt: datetime | None = None,
    until_dt: datetime | None = None,
) -> tuple[dict[str, int], dict[str, dict[str, str]]]:
    """
    Syncs upcoming, modified, and cancelled Calendar events.
    Returns:
      - stats_dict
      - calendar_doc_meta: {doc_id: {"event_title": ..., "doc_title": ..., "event_start": ...}}
    """
    cal_cfg = config.get("calendar", {})
    if not cal_cfg.get("enabled", True):
        return {"inserted": 0, "updated": 0, "unchanged": 0}, {}

    now = datetime.now(timezone.utc)
    since_dt = calendar_since(config, since_dt, now)
    if until_dt is None:
        until_dt = now + timedelta(days=int(cal_cfg.get("lookahead_days", 14)))

    user_email = config.get("user", {}).get("email", "")
    calendar_ids: list[str] = list(cal_cfg.get("calendar_ids", ["primary"]))
    pacer = QuotaPacer(400, min_interval_sec=0.05, label="calendar")

    stats = {"inserted": 0, "updated": 0, "unchanged": 0}
    calendar_doc_meta: dict[str, dict[str, str]] = {}
    doc_start_utc: dict[str, str] = {}
    now_utc = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    # Match the Worker namespace in calendar_sync.ts, including recurring RSVP identity.
    epoch = db.get_sync_value("calendar_epoch")
    for cal_id in calendar_ids:
        prefix = f"calendar@{epoch}:{hashlib.sha256(cal_id.encode()).hexdigest()}:" if epoch else f"calendar:{cal_id}:"
        page_token: str | None = None
        while True:
            resp = execute_with_retry(
                lambda cid=cal_id, pt=page_token: service.events()
                .list(
                    calendarId=cid,
                    timeMin=since_dt.isoformat(),
                    timeMax=until_dt.isoformat(),
                    singleEvents=True,
                    showDeleted=True,
                    orderBy="startTime",
                    pageToken=pt,
                    maxResults=250,
                )
                .execute(),
                pacer=pacer,
                cost=1,
                label="calendar",
            )
            events = resp.get("items", [])

            for event in events:
                event_id = event["id"]
                source_key = f"{prefix}{event_id}"
                status = event.get("status", "confirmed")
                prev = db.get_raw_item_payload(source_key)

                if status == "cancelled":
                    if prev is None and not event.get("summary"):
                        continue
                    title = event.get("summary") or (
                        prev.get("title", "(Cancelled Event)")
                        if prev
                        else "(Cancelled Event)"
                    )
                    start_str = (
                        _extract_event_time(event.get("start"))
                        or _extract_event_time(event.get("originalStartTime"))
                        or (prev.get("start", "") if prev else "")
                    )
                    end_str = _extract_event_time(event.get("end")) or (
                        prev.get("end", "") if prev else ""
                    )
                    payload: dict[str, Any] = {
                        "title": title,
                        "status": "cancelled",
                        "start": start_str,
                        "end": end_str,
                        "change_hint": "CANCELLED",
                    }
                else:
                    title = event.get("summary", "(Untitled Event)")
                    start_str = _extract_event_time(event.get("start"))
                    end_str = _extract_event_time(event.get("end"))
                    description = (event.get("description") or "").strip()
                    if len(description) > 1200:
                        description = description[:1200].rstrip() + " [... truncated]"
                    location = (event.get("location") or "").strip()
                    my_rsvp, attendees, attendee_records, attendee_count = _summarize_attendees(
                        event.get("attendees", []) or [], user_email
                    )
                    if event.get("attendeesOmitted"):
                        # Partial results cannot replace a previously known guest list or establish an exact count.
                        if prev:
                            attendees = prev.get("attendees") or attendees
                            attendee_records = prev.get("attendee_records") or attendee_records
                            attendee_count = prev.get("attendee_count") or 0
                            if my_rsvp == "organizer_or_unknown":
                                my_rsvp = prev.get("my_rsvp") or my_rsvp
                        else:
                            attendee_count = 0
                    doc_links = _extract_doc_links(event)
                    if doc_links:
                        start_utc = (
                            localtime.utc_stamp(localtime.day_start_utc(start_str))
                            if start_str and len(start_str) == 10
                            else localtime.utc_stamp(start_str) if start_str else ""
                        )
                        for doc_id, doc_title in doc_links.items():
                            prev_meta = calendar_doc_meta.get(doc_id)
                            # Prefer richer metadata or newer past/current occurrences over older/future recurring instances.
                            if prev_meta is None:
                                calendar_doc_meta[doc_id] = {
                                    "event_title": title,
                                    "doc_title": doc_title,
                                    "event_start": start_str,
                                }
                                doc_start_utc[doc_id] = start_utc
                            else:
                                if doc_title and not prev_meta.get("doc_title"):
                                    prev_meta["doc_title"] = doc_title
                                prev_utc = doc_start_utc.get(doc_id, "")
                                if start_utc and start_utc <= now_utc and (not prev_utc or prev_utc > now_utc or start_utc > prev_utc):
                                    prev_meta["event_title"] = title
                                    prev_meta["event_start"] = start_str
                                    doc_start_utc[doc_id] = start_utc

                    change_hints: list[str] = []
                    if prev:
                        if prev.get("status") == "cancelled":
                            change_hints.append("REINSTATED")
                        if prev.get("start") and prev.get("start") != start_str:
                            change_hints.append(
                                f"RESCHEDULED from {prev['start']} to {start_str}"
                            )
                        if prev.get("title") and prev.get("title") != title:
                            change_hints.append(f"RENAMED from '{prev['title']}'")
                        if prev.get("description", "") != description:
                            change_hints.append("DESCRIPTION UPDATED")

                    meet_link = str(event.get("hangoutLink") or "")
                    if not meet_link:
                        for ep in (event.get("conferenceData") or {}).get("entryPoints") or []:
                            if ep.get("entryPointType") == "video" and ep.get("uri"):
                                meet_link = str(ep["uri"])
                                break
                    org = event.get("organizer") or {}
                    organizer = org.get("displayName") or org.get("email", "")
                    organizer_email = str(org.get("email") or "").strip().lower()
                    if event.get("attendeesOmitted") and prev:
                        if not organizer:
                            organizer = prev.get("organizer") or ""
                        if not organizer_email:
                            organizer_email = prev.get("organizer_email") or ""
                    payload = {
                        "title": title,
                        "status": status,
                        "start": start_str,
                        "end": end_str,
                        "my_rsvp": my_rsvp,
                        "organizer": organizer,
                        "link": event.get("htmlLink", ""),
                        "meet_link": meet_link,
                        "event_type": event.get("eventType", "default"),
                        "has_call": bool(meet_link or event.get("conferenceData")),
                    }
                    if organizer_email:
                        payload["organizer_email"] = organizer_email
                    if location:
                        payload["location"] = location
                    if description:
                        payload["description"] = description
                    if attendees:
                        payload["attendees"] = attendees
                    if attendee_records:
                        payload["attendee_records"] = attendee_records
                    if attendee_count:
                        payload["attendee_count"] = attendee_count
                    # Keep provider IDs separate: attached_docs is a display list that
                    # also includes arbitrary links from the event description.
                    doc_ids = sorted({
                        a["fileId"] for a in event.get("attachments") or []
                        if a.get("mimeType") == "application/vnd.google-apps.document"
                        and isinstance(a.get("fileId"), str) and a["fileId"]
                    })
                    if doc_ids:
                        payload["attached_doc_ids"] = doc_ids
                    if doc_links:
                        payload["attached_docs"] = [
                            t or fid for fid, t in doc_links.items()
                        ]
                    if change_hints:
                        payload["change_hint"] = "; ".join(change_hints)

                fingerprint = json.dumps(
                    {
                        "title": payload.get("title"),
                        "status": payload.get("status"),
                        "start": payload.get("start"),
                        "end": payload.get("end"),
                        "my_rsvp": payload.get("my_rsvp"),
                        "organizer": payload.get("organizer") or "",
                        **({"organizer_email": payload["organizer_email"]} if "organizer_email" in payload else {}),
                        "attendees": payload.get("attendees") or [],
                        **({"attendee_records": payload["attendee_records"]} if "attendee_records" in payload else {}),
                        **({"attendee_count": payload["attendee_count"]} if "attendee_count" in payload else {}),
                        "location": payload.get("location"),
                        "description": payload.get("description"),
                        "attached_docs": payload.get("attached_docs"),
                        **({"attached_doc_ids": payload["attached_doc_ids"]} if "attached_doc_ids" in payload else {}),
                        "link": payload.get("link"),
                        "meet_link": payload.get("meet_link"),
                        "has_call": payload.get("has_call"),
                    },
                    sort_keys=True,
                    ensure_ascii=False,
                )
                mod_hash = hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]

                item_ts = start_str or event.get("updated") or now.replace(
                    microsecond=0
                ).isoformat()
                if len(item_ts) == 10:
                    item_ts = localtime.day_start_utc(item_ts)
                item_ts = localtime.utc_stamp(item_ts)

                series = event.get("recurringEventId")
                result = db.upsert_raw_item(
                    source_key=source_key,
                    source_type="calendar",
                    thread_id=f"{prefix}series:{series}" if epoch and series else series,
                    container=cal_id,
                    item_timestamp=item_ts,
                    modified_token=mod_hash,
                    payload=payload,
                    mark_unprocessed=False,
                )
                stats[result] += 1

            page_token = resp.get("nextPageToken")
            if not page_token:
                break

    return stats, calendar_doc_meta
