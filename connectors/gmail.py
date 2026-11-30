from __future__ import annotations

import base64
import hashlib
import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any

from bs4 import BeautifulSoup

from connectors.rate_limit import QuotaPacer, execute_with_retry
from core.db import WorkspaceDB

# Post-May 2026 Gmail API quota unit costs
COST_MESSAGES_LIST = 5
COST_MESSAGES_GET_FULL = 60
COST_THREADS_GET_FULL = 120

_QUOTE_SPLIT_PATTERNS = [
    re.compile(r"\nOn .{10,120}\s+wrote:\s*\n", flags=re.IGNORECASE | re.DOTALL),
    re.compile(r"\n-{3,}\s*Original Message\s*-{3,}", flags=re.IGNORECASE),
    re.compile(r"\n-{3,}\s*Forwarded message\s*-{3,}", flags=re.IGNORECASE),
    re.compile(r"\nFrom:\s+.+\nSent:\s+.+\nTo:\s+", flags=re.IGNORECASE),
]


def _decode_b64url(data: str) -> str:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + padding).decode("utf-8", errors="replace")


def _extract_headers(headers: list[dict[str, str]]) -> dict[str, str]:
    wanted = {"from", "to", "cc", "subject", "date"}
    out: dict[str, str] = {}
    for h in headers:
        name = h.get("name", "").lower()
        if name in wanted and name not in out:
            out[name] = h.get("value", "").strip()
    return out


def _html_to_clean_text(html: str) -> str:
    soup = BeautifulSoup(html, "html.parser")
    for tag in soup(["script", "style", "head", "noscript"]):
        tag.decompose()
    fallback = soup.get_text(separator="\n")
    for quoted in soup.select("div.gmail_quote, div.gmail_extra, blockquote"):
        quoted.decompose()
    cleaned = soup.get_text(separator="\n").strip()
    return cleaned if cleaned else fallback.strip()


def _strip_quoted_replies(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        return ""
    candidate = text
    for pat in _QUOTE_SPLIT_PATTERNS:
        m = pat.search(candidate)
        if m:
            prefix = candidate[: m.start()].strip()
            if len(prefix) >= 15:
                candidate = prefix
    non_quoted = [
        line for line in candidate.splitlines() if not line.lstrip().startswith(">")
    ]
    cleaned = re.sub(r"\n{3,}", "\n\n", "\n".join(non_quoted)).strip()
    return cleaned if cleaned else text


def _extract_body(payload: dict[str, Any]) -> str:
    plain_parts: list[str] = []
    html_parts: list[str] = []

    def walk(part: dict[str, Any]) -> None:
        mime = part.get("mimeType", "")
        data = (part.get("body") or {}).get("data")
        if mime == "text/plain" and data:
            plain_parts.append(_decode_b64url(data))
        elif mime == "text/html" and data:
            html_parts.append(_decode_b64url(data))
        for child in part.get("parts", []) or []:
            walk(child)

    walk(payload)
    if plain_parts:
        raw_text = "\n".join(plain_parts)
    elif html_parts:
        raw_text = "\n".join(_html_to_clean_text(h) for h in html_parts)
    else:
        return ""
    return _strip_quoted_replies(raw_text)


def _list_attachment_names(payload: dict[str, Any]) -> list[str]:
    names: list[str] = []

    def walk(part: dict[str, Any]) -> None:
        if part.get("filename"):
            names.append(part["filename"])
        for child in part.get("parts", []) or []:
            walk(child)

    walk(payload)
    return names


def _is_ignored_sender(sender: str, ignored_senders: list[str]) -> bool:
    s = sender.lower()
    return any(p.lower() in s for p in ignored_senders if p)


def _store_gmail_message(
    msg: dict[str, Any],
    db: WorkspaceDB,
    *,
    ignored_senders: list[str],
    max_chars: int,
    now: datetime,
    stats: dict[str, int],
) -> None:
    if "DRAFT" in (msg.get("labelIds") or []):
        stats["skipped"] += 1
        return

    payload_obj = msg.get("payload", {})
    headers = _extract_headers(payload_obj.get("headers", []))
    sender = headers.get("from", "")
    if _is_ignored_sender(sender, ignored_senders):
        stats["skipped"] += 1
        return

    msg_id = msg["id"]
    internal_ms = int(msg.get("internalDate", "0"))
    item_dt = (
        datetime.fromtimestamp(internal_ms / 1000.0, tz=timezone.utc)
        if internal_ms
        else now
    )
    body = _extract_body(payload_obj) or msg.get("snippet", "")
    if len(body) > max_chars:
        body = body[:max_chars].rstrip() + "\n[... truncated]"

    subject = headers.get("subject", "(No Subject)")
    attachments = _list_attachment_names(payload_obj)
    mod_hash = hashlib.sha256(f"{msg_id}|{subject}|{body}".encode("utf-8")).hexdigest()[:16]

    item_payload: dict[str, Any] = {
        "from": sender,
        "to": headers.get("to", ""),
        "cc": headers.get("cc", ""),
        "subject": subject,
        "body": body,
    }
    if attachments:
        item_payload["attachments"] = attachments

    res = db.upsert_raw_item(
        source_key=f"gmail:{msg_id}",
        source_type="gmail",
        thread_id=msg.get("threadId"),
        container="gmail",
        item_timestamp=item_dt.replace(microsecond=0).isoformat(),
        modified_token=mod_hash,
        payload=item_payload,
    )
    stats[res] += 1


def sync_gmail(
    service: Any,
    db: WorkspaceDB,
    config: dict[str, Any],
    *,
    since_dt: datetime | None = None,
    until_dt: datetime | None = None,
    update_watermark: bool = True,
) -> dict[str, int]:
    """
    Quota-aware incremental Gmail sync:
    - Pushes ignored_senders server-side into q (0 units)
    - Skips already-cached message IDs in SQLite (0 units; resumable)
    - Uses threads.get (120u) for 3+ new messages in the same thread
    - Paces safely below 6,000 units/min via shared QuotaPacer
    """
    gmail_cfg = config.get("gmail", {})
    if not gmail_cfg.get("enabled", True):
        return {"inserted": 0, "updated": 0, "unchanged": 0, "skipped": 0}

    now = datetime.now(timezone.utc)
    if since_dt is None:
        saved = db.get_sync_value("last_sync_gmail")
        since_dt = (
            datetime.fromisoformat(saved) - timedelta(minutes=5)
            if saved
            else now - timedelta(days=2)
        )

    ignored_senders = [
        str(s).strip() for s in (gmail_cfg.get("ignored_senders") or []) if str(s).strip()
    ]
    max_chars = int(gmail_cfg.get("max_body_chars", 3000))
    pacer = QuotaPacer(
        int(gmail_cfg.get("max_units_per_minute", 4500)),
        min_interval_sec=0.15,
        label="gmail",
    )

    query_parts = [f"after:{int(since_dt.timestamp())}"]
    if until_dt is not None:
        query_parts.append(f"before:{int(until_dt.timestamp())}")
    exclude_q = str(gmail_cfg.get("exclude_query", "")).strip()
    if exclude_q:
        query_parts.append(exclude_q)
    for sender in ignored_senders:
        query_parts.append(f'-from:"{sender.replace(chr(34), "")}"')
    query = " ".join(query_parts)

    message_refs: list[dict[str, str]] = []
    page_token: str | None = None
    while True:
        resp = execute_with_retry(
            lambda pt=page_token: service.users()
            .messages()
            .list(userId="me", q=query, pageToken=pt, maxResults=200)
            .execute(),
            pacer=pacer,
            cost=COST_MESSAGES_LIST,
            label="gmail",
        )
        message_refs.extend(resp.get("messages", []))
        page_token = resp.get("nextPageToken")
        if not page_token:
            break

    stats = {"inserted": 0, "updated": 0, "unchanged": 0, "skipped": 0}
    existing_ids = {k.removeprefix("gmail:") for k in db.get_existing_source_keys("gmail")}
    uncached = []
    for ref in message_refs:
        if ref["id"] in existing_ids:
            stats["unchanged"] += 1
        else:
            uncached.append(ref)

    if not uncached:
        if update_watermark and until_dt is None:
            db.set_sync_value("last_sync_gmail", now.replace(microsecond=0).isoformat())
        return stats

    by_thread: dict[str, list[str]] = defaultdict(list)
    for ref in uncached:
        by_thread[ref.get("threadId") or ref["id"]].append(ref["id"])

    total = len(uncached)
    done = 0
    print(
        f"       [gmail] {len(message_refs)} matched "
        f"({stats['unchanged']} cached, {total} new across {len(by_thread)} thread(s))..."
    )

    for thread_id, msg_ids in by_thread.items():
        if len(msg_ids) >= 3:
            thread_obj = execute_with_retry(
                lambda t=thread_id: service.users()
                .threads()
                .get(userId="me", id=t, format="full")
                .execute(),
                pacer=pacer,
                cost=COST_THREADS_GET_FULL,
                label="gmail",
            )
            wanted = set(msg_ids)
            for msg in thread_obj.get("messages", []):
                if msg["id"] in wanted:
                    _store_gmail_message(
                        msg, db, ignored_senders=ignored_senders,
                        max_chars=max_chars, now=now, stats=stats,
                    )
                    done += 1
        else:
            for msg_id in msg_ids:
                msg = execute_with_retry(
                    lambda m=msg_id: service.users()
                    .messages()
                    .get(userId="me", id=m, format="full")
                    .execute(),
                    pacer=pacer,
                    cost=COST_MESSAGES_GET_FULL,
                    label="gmail",
                )
                _store_gmail_message(
                    msg, db, ignored_senders=ignored_senders,
                    max_chars=max_chars, now=now, stats=stats,
                )
                done += 1

        if done % 25 == 0 or done == total:
            print(f"       [gmail] Progress: {done}/{total} new email(s) saved.")

    if update_watermark and until_dt is None:
        db.set_sync_value("last_sync_gmail", now.replace(microsecond=0).isoformat())

    return stats
