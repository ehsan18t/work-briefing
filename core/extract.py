from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import unicodedata
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Iterable

import yaml

from connectors.chat import chat_space_id, load_chat_users, resolve_chat_project
from core import about, jira_identity, localtime, meeting_progress
from core.db import CLOSED_STATUSES, WorkspaceDB, utc_now_iso
from core.groups import (DM_SESSION_GAP, OUTPUT_TOKENS_PER_ITEM, Chunk, Group, Item, context_before, find_refs,
                         is_unthreaded, meeting_items, next_chunk, without_keys)
from core.meeting_links import strip_meeting_title_suffix, title_date_stamps
from core.meeting_progress import WorkKey
from core.prompts import BRIEFING_RULES, IGNORE_REASONS

KINDS = ("reply", "review", "qa", "task")
IMPACTS = ("production", "release", "blocks", "none")
PRIORITIES = ("urgent", "high", "medium", "low")
PREFIX = {"chat": "c", "email": "e", "meeting": "m"}
_CATEGORY = {"review": "pr_review", "qa": "qa"}
_DUE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$")
_MENTION_RE = re.compile(r"<(users/[\w-]+)>")
_SPEAKER_PREFIX_RE = re.compile(r"^[\*_~`]*([A-Za-z\u00C0-\u024F\u0980-\u09FF][^:\n]{0,59}?)[\*_~`]*:\s+\S")
_PRESENTATION_RE = re.compile(r"['’]s\s+presentation$", re.IGNORECASE)
_NON_SPEAKER_LABELS = frozenset({"http", "https", "mailto", "note", "due", "task", "item", "quote", "owner", "requester"})
SECTIONS = ("new_tasks", "updates", "resolved", "reopened", "fyi", "waiting_on_others")


def _iso_str(value: Any) -> str:
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if value is None:
        return ""
    return str(value).strip()


def _clean_why(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return re.sub(r"\s+", " ", value).strip()[:160]


def _speaker_from_quote(quote: str) -> str:
    m = _SPEAKER_PREFIX_RE.match(quote.strip())
    if not m:
        return ""
    cand = _PRESENTATION_RE.sub("", m.group(1).strip()).strip()
    if not cand or cand.lower() in _NON_SPEAKER_LABELS or "://" in cand or "/" in cand:
        return ""
    return cand


def _choose_meeting_who(quote: str, fallback_person: str) -> str:
    speaker = _speaker_from_quote(quote)
    person = fallback_person.strip()
    if speaker and person:
        if person.lower() == speaker.lower() or person.lower().startswith(speaker.lower() + " "):
            return person
        return speaker
    return speaker or person


def _evidence_key(ev: dict[str, Any]) -> tuple[Any, ...]:
    source = str(ev.get("source") or "")
    if source.startswith("transcript:"):
        ordinal = ev.get("ordinal")
        if isinstance(ordinal, int) and not isinstance(ordinal, bool):
            return ("transcript_ord", source, ordinal)
        quote = str(ev.get("quote") or "")
        return ("transcript_hash", source, hashlib.sha256(quote.encode("utf-8")).hexdigest()[:12])
    return ("source", source)


def merge_evidence(
    existing: Iterable[dict[str, Any]], incoming: Iterable[dict[str, Any]]
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    index: dict[tuple[Any, ...], int] = {}
    for raw in (*existing, *incoming):
        if not isinstance(raw, dict):
            continue
        source = str(raw.get("source") or "").strip()
        if not source:
            continue
        ev = dict(raw)
        key = _evidence_key(ev)
        if key in index:
            prev = out[index[key]]
            for k in ("why", "calendar_series_id", "who", "quote", "where", "when", "link"):
                if ev.get(k) and not prev.get(k):
                    prev[k] = ev[k]
            continue
        index[key] = len(out)
        out.append(ev)
    return out


class PatchError(ValueError):
    pass


@dataclass
class Report:
    added: list[str] = field(default_factory=list)
    updated: list[str] = field(default_factory=list)
    closed: list[str] = field(default_factory=list)
    reopened: list[str] = field(default_factory=list)
    notes: int = 0
    ignored: int = 0
    skipped: list[str] = field(default_factory=list)
    unprocessed: int = 0


def _short_name_phrase(text: str) -> str:
    # Combining marks (including Bengali vowel signs) belong to the name, not a word boundary.
    letters = (c if c.isalnum() or c == "_" or unicodedata.category(c).startswith("M") else " "
               for c in unicodedata.normalize("NFC", text.lower()))
    return " ".join("".join(letters).split())


class Names:
    def __init__(self, db: WorkspaceDB, config: dict[str, Any]):
        user = config.get("user", {})
        self.users = load_chat_users(db, config)
        self.me = {str(user.get("name", "")).lower(), str(user.get("email", "")).lower()} - {""}

        aliases = user.get("aliases") or []
        self.sender_aliases = {
            a.lower().strip() for a in aliases if isinstance(a, str) and a.strip()
        } if isinstance(aliases, list) else set()
        self.called: set[str] = set()
        self.short_names: set[str] = set()
        for call in (user.get("name"), *self.sender_aliases):
            words = _normal(call).split() if isinstance(call, str) else []
            long_words = [w for w in words if len(w) >= 4]
            if long_words:
                self.called.update(long_words)
            elif words:
                self.short_names.add(_short_name_phrase(call))

    def named_in(self, statement: str) -> bool:
        if self.called.intersection(_normal(statement).split()):
            return True
        if not self.short_names:
            return False
        text = f" {_short_name_phrase(statement)} "
        return any(f" {name} " in text for name in self.short_names)

    def is_me(self, name: str) -> bool:
        low = name.lower().strip()
        return low in self.me or any("@" in m and f"<{m}>" in low for m in self.me)

    def is_my_sender(self, name: str) -> bool:
        # Only message identities use aliases, not the Jira reporter fallback.
        low = name.lower().strip()
        if self.is_me(name) or low in self.sender_aliases:
            return True
        mailbox = re.fullmatch(r"[^<>@]*<([^<>\s@]+@[^<>\s@]+)>", low)
        return bool(mailbox and mailbox[1] in self.sender_aliases)

    def sender(self, name: str) -> str:
        name = self.users.get(name, name)
        return "me" if self.is_my_sender(name) else name

    def text(self, text: str) -> str:
        def swap(m: re.Match[str]) -> str:
            if m.group(1) == "users/all":
                return "@all"
            name = self.users.get(m.group(1), "")
            return "@me" if self.is_my_sender(name) else f"@{name or 'someone'}"

        return _MENTION_RE.sub(swap, text)


def _task_view(t: dict[str, Any]) -> dict[str, Any]:
    out = {"id": t["id"], "kind": t["kind"], "title": t["title"], "project": t["project"]}
    for key, value in (
        ("due", t["due_date"]), ("asked_by", t["requester"]), ("waiting", t["waiting_on_me"]),
        ("refs", t["refs"]), ("tracked_by", "code" if t["source_id"] else None),
        ("note", (t["notes"] or "")[-200:]),
    ):
        if value:
            out[key] = value
    return out


_BROADCAST_RE = re.compile(r"(@all\b|\b(?:guys|everyone|everybody|team|all of you|folks)\b)", re.IGNORECASE)
_REQUEST_RE = re.compile(r"\b(please|pls|plz|kindly|can you|could you|make sure|need you|expected to|must)\b", re.IGNORECASE)
_CC_ONLY_RE = re.compile(r"\b(?:cc|fyi)[.:\s]+(?:[^.\n]*?@me\b)", re.IGNORECASE)
_CASUAL_DM_RE = re.compile(
    r"^(?:thanks?|thank you|thx|ty|ok(?:ay)?|got it|sounds good|no worries|np|sure thing|"
    r"cool|awesome|nice|great|haha+|lol|good (?:morning|afternoon|evening|night)|happy\b|"
    r"welcome|you're welcome|cheers|noted|acknowledged|done|yep|yeah|yes|nope)\b",
    re.IGNORECASE,
)


def _needs_answer(group: Group, item: Any, sender: str, text: str) -> bool:
    if group.kind == "meeting":
        return item.extra.get("section") == "my_action_items"
    if group.kind == "email" or sender == "me":
        return False
    if "@me" in text:
        # Ignore pure CC/FYI mentions like "cc. @me" when @me is not addressed elsewhere in the message.
        without_cc = _CC_ONLY_RE.sub("", text)
        if "@me" in without_cc:
            return True
    role = group.header.get("channel_role")
    if role in ("group", "work", "announcement") and _BROADCAST_RE.search(text) and _REQUEST_RE.search(text):
        return True
    cleaned = re.sub(r"<?https?://\S+|<customEmojis\S+", " ", text).strip()
    words = cleaned.split()
    # A bare link, a short reply, or a casual acknowledgement without a question/ask in a DM asks nothing.
    if role != "dm" or len(words) < 4:
        return False
    if "?" not in cleaned and not _REQUEST_RE.search(cleaned) and _CASUAL_DM_RE.match(cleaned) and len(words) <= 12:
        return False
    return True


def _dm_partners(db: WorkspaceDB, names: Names) -> dict[str, str]:
    """Infer the other participant's name for each DIRECT_MESSAGE container from stored messages."""
    out: dict[str, str] = {}
    for row in db.get_raw_items("chat"):
        container = row["container"] or ""
        if "DIRECT_MESSAGE" not in container or container in out:
            continue
        who = names.sender(row["payload"].get("sender") or "")
        if who and who != "me" and not who.startswith("users/"):
            out[container] = who
    return out


def calendar_lines(db: WorkspaceDB) -> list[str]:
    now = datetime.now(timezone.utc)
    out = []
    for row in db.get_raw_items("calendar"):
        p, start = row["payload"], localtime.parse_iso(row["item_timestamp"])
        near = timedelta(days=-7) <= start - now <= timedelta(days=7)
        if near and p.get("status") != "cancelled" and p.get("event_type") in (None, "default"):
            out.append(f"{localtime.local_weekday_minute(row['item_timestamp'])} {p.get('title')}")
    return out


def build_prompt(
    db: WorkspaceDB, config: dict[str, Any], batch_id: str, groups: list[Group], about_tokens: int = 0
) -> tuple[str, dict[str, str], list[str], dict[str, Any]]:
    names = Names(db, config)
    limit = int(config.get("chat", {}).get("thread_context_messages", 3))
    aliases: dict[str, str] = {}
    meetings: dict[str, Any] = {}
    counts = dict.fromkeys(PREFIX.values(), 0)
    blocks = []
    needs: list[str] = []
    chat_cfg = config.get("chat") or {}
    partners = _dm_partners(db, names)
    for g in groups:
        block: dict[str, Any] = {"type": g.kind, **g.header}
        if g.kind == "chat":
            space = str(block.get("space") or "")
            if not block.get("project"):
                proj = resolve_chat_project(chat_cfg, container_label=space)
                if proj:
                    block["project"] = proj
                    block["channel_role"] = "work"
            if block.get("channel_role") == "dm" and space in partners:
                block["with"] = partners[space]
        context = [
            {**c, "from": names.sender(c["from"]), "text": names.text(c["text"])}
            for c in context_before(db, g, limit)
        ]
        if context:
            block["context_readonly"] = context
        messages = []
        ordered = sorted(g.items, key=lambda i: (i.timestamp, i.source_key))
        threads = [i.extra.get("thread") for i in ordered]
        shared = [t for t in dict.fromkeys(threads) if t and threads.count(t) > 1]
        for item in ordered:
            prefix = PREFIX[g.kind]
            counts[prefix] += 1
            alias = f"{prefix}{counts[prefix]}"
            aliases[alias] = item.source_key
            if item.ordinal is not None:
                manifest = meetings.setdefault(item.source_key, {"version": item.revision, "ordinals": {}})
                manifest["ordinals"][alias] = item.ordinal
            message = {"a": alias, "time": localtime.local_weekday_minute(item.timestamp)}
            if item.sender:
                message["from"] = names.sender(item.sender)
            text = names.text(item.text)
            extra = {k: v for k, v in item.extra.items() if k != "thread"}
            if item.extra.get("thread") in shared:
                extra["thread"] = shared.index(item.extra["thread"]) + 1
            if _needs_answer(g, item, message.get("from", ""), text):
                needs.append(alias)
                extra["must_answer"] = True
            messages.append({**message, "text": text, **extra})
        block["messages"] = messages
        blocks.append(block)

    # Only scan new messages (not read-only context) so old digests do not bloat `about`.
    texts = [f"{b.get('subject', '')} {m['text']}" for b in blocks for m in b["messages"]]
    known = about.About(db, config).block(texts, about_tokens) if about_tokens else []
    user = config.get("user", {})
    history = int(config["storage"].get("completed_history_days", 30))
    with db.connect() as conn:
        open_waiting = [
            {"id": r["id"], "who": r["who"], "what": r["title"], **({"due": r["due"]} if r["due"] else {})}
            for r in conn.execute("SELECT id, who, title, due FROM notes WHERE type = 'waiting' AND closed_at IS NULL ORDER BY id")
        ]
        open_info = [
            {"id": r["id"], "title": r["title"]}
            for r in conn.execute("SELECT id, title FROM notes WHERE type = 'info' AND closed_at IS NULL ORDER BY id")
        ]
    data = {
        "batch_id": batch_id,
        "today": localtime.local_weekday_minute(utc_now_iso()),
        "calendar": calendar_lines(db),
        "me": {"name": user.get("name"), "aliases": user.get("aliases", []), "email": user.get("email")},
        "my_projects": [
            {
                "name": p.get("name", ""),
                "shorthand": p.get("shorthand", ""),
                **({"keywords": p["keywords"]} if p.get("keywords") else {}),
            }
            for p in (config.get("projects") or [])
        ],
        "open_tasks": [_task_view(t) for t in db.get_active_tasks() if (t.get("scope") or "work") != "personal"],
        **({"open_waiting": open_waiting} if open_waiting else {}),
        **({"open_info": open_info} if open_info else {}),
        "recently_closed": [
            {"id": t["id"], "title": t["title"], "outcome": t["outcome"]}
            for t in db.get_completed_tasks_window(days=history)
            if not t["source_id"] and (t.get("scope") or "work") != "personal"
        ],
        **({"about": known} if known else {}),
        "groups": blocks,
    }
    return BRIEFING_RULES + json.dumps(data, ensure_ascii=False, separators=(",", ":")), aliases, needs, meetings


class MeetingTooLarge(ValueError):
    def __init__(self, item: Item, budget: str):
        self.key = item.work_key
        super().__init__(
            f"Meeting statement {(item.ordinal or 0) + 1} ({item.source_key}) exceeds the {budget} budget. "
            f"It remains pending; raise the {budget} token limit or shorten the extracted statement."
        )


def fit_chunk(
    db: WorkspaceDB,
    config: dict[str, Any],
    chunk: Chunk,
    *,
    limit: int,
    count_tokens: Callable[[str], int],
    attempted: set[WorkKey] | None = None,
) -> tuple[str, str]:
    """Drops whole clusters from the end until the finished prompt fits, then stores the batch."""
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
    clusters = list(chunk.clusters)
    about_tokens = int(limit * about.SHARE)
    while True:
        groups = [g for c in clusters for g in c]
        base = (meeting_progress.WIRE_PREFIX + stamp if any(g.kind == "meeting" for g in groups)
                else "B-" + stamp[:-3])
        prompt, aliases, needs, meetings = build_prompt(db, config, base, groups, about_tokens)
        if count_tokens(prompt) <= limit:
            break
        if len(clusters) > 1:
            clusters.pop()
        elif len(clusters[0]) > 1:
            clusters[0] = clusters[0][:-1]
        elif len(clusters[0][0].items) > 1:
            g = clusters[0][0]
            items = sorted(g.items, key=lambda i: i.timestamp)
            clusters[0] = [Group(g.kind, g.key, g.header, items[: len(items) // 2])]
        elif about_tokens:
            about_tokens = 0
        else:
            g = clusters[0][0]
            if g.kind == "meeting":
                raise MeetingTooLarge(g.items[0], "input")
            item_day = g.items[0].timestamp[:10] if g.items else ""
            desc = f"[{item_day}] {g.header}" if item_day else g.header
            print(f"       [chunk] Warning: one item alone exceeds the input budget, sending it anyway: {desc}")
            break
    with db.connect() as conn:
        conn.execute(
            "INSERT INTO batches(id, aliases_json, versions_json, needs_json, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (meeting_progress.manifest_key(base), json.dumps(aliases),
             json.dumps(meetings | _raw_versions(conn, set(aliases.values()) - meetings.keys())),
             json.dumps(needs), utc_now_iso()),
        )
    if attempted is not None:
        attempted.update(i.work_key for g in groups for i in g.items)
    return base, prompt


def next_batch(
    db: WorkspaceDB, config: dict[str, Any], groups: list[Group], max_in: int, max_out: int, *,
    limit: int, count_tokens: Callable[[str], int], attempted: set[WorkKey],
    oversized: Callable[[str], None] = print,
) -> tuple[str, str] | None:
    """Skip individual oversized statements for this run, without starving the remaining work."""
    while chunk := next_chunk(groups, max_in, max_out):
        try:
            first = chunk.groups[0]
            if first.kind == "meeting" and max_out < OUTPUT_TOKENS_PER_ITEM:
                raise MeetingTooLarge(first.items[0], "output")
            return fit_chunk(db, config, chunk, limit=limit, count_tokens=count_tokens, attempted=attempted)
        except MeetingTooLarge as exc:
            oversized(str(exc))
            attempted.add(exc.key)
            groups = without_keys(groups, {exc.key})
    return None


def _raw_versions(conn: Any, sources: Iterable[str]) -> dict[str, str]:
    out = {}
    for source in sources:
        row = conn.execute("SELECT modified_token FROM raw_items WHERE source_key = ?", (source,)).fetchone()
        out[source] = row[0] if row else ""
    return out


def _batch(db: WorkspaceDB, batch_id: str) -> sqlite3.Row:
    with db.connect() as conn:
        row = conn.execute(
            "SELECT aliases_json, versions_json, needs_json FROM batches WHERE id = ?",
            (meeting_progress.manifest_key(batch_id),),
        ).fetchone()
        if not row and conn.execute("SELECT 1 FROM batches WHERE id = ?",
                                    (meeting_progress.archived_key(batch_id),)).fetchone():
            raise PatchError("This legacy meeting export was superseded. Re-export the pending work.")
    if not row:
        raise PatchError(f"Unknown batch_id '{batch_id}'. Copy it exactly from the prompt.")
    if db.is_batch_applied(batch_id):
        raise PatchError(f"Batch '{batch_id}' was already applied.")
    return row


def get_batch(db: WorkspaceDB, batch_id: str) -> dict[str, str]:
    return json.loads(_batch(db, batch_id)["aliases_json"])


def parse_reply(text: str) -> dict[str, Any]:
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise PatchError("The reply contains no JSON object.")
    try:
        data = json.loads(text[start : end + 1])
    except json.JSONDecodeError as exc:
        raise PatchError(f"Invalid JSON: {exc}") from exc
    if not isinstance(data, dict):
        raise PatchError("The reply must be a JSON object.")
    return data


def _normal(text: str) -> str:
    return re.sub(r"[^\w]+", " ", text.lower()).strip()


def _transcript_prose(raw_yaml: str) -> str:
    """Spoken quotes and text values from extracted YAML, excluding structured keys like `due: '2026-11-24'`."""
    import yaml

    try:
        parsed = yaml.safe_load(raw_yaml)
    except yaml.YAMLError:
        return raw_yaml
    if not isinstance(parsed, dict):
        return raw_yaml
    parts: list[str] = [str(parsed.get("summary") or "")]
    for entry in parsed.get("my_action_items") or []:
        if isinstance(entry, dict):
            parts.append(str(entry.get("quote") or ""))
            parts.append(str(entry.get("task") or ""))
        else:
            parts.append(str(entry))
    for entry in parsed.get("waiting_on_others") or []:
        if isinstance(entry, dict):
            parts.append(str(entry.get("item") or ""))
        else:
            parts.append(str(entry))
    for key in ("decisions", "open_questions"):
        for entry in parsed.get(key) or []:
            parts.append(str(entry))
    return " ".join(parts)


def _source_texts(db: WorkspaceDB, config: dict[str, Any], sources: list[str], *, normalized: bool = True) -> str:
    names = Names(db, config)
    out = []
    for src in sources:
        if src.startswith("transcript:"):
            row = db.get_transcript_by_id(src.split(":", 1)[1]) or {}
            out.append(_transcript_prose(row.get("extracted_yaml") or ""))
        else:
            p = db.get_raw_item_payload(src) or {}
            out.append(" ".join(str(p.get(k) or "") for k in ("text", "subject", "body")))
    text = names.text(" ".join(out))
    return _normal(text) if normalized else text


_NOW_RE = re.compile(r"(?<!got )(?<!received )\b(today|tonight|asap|eod)\b", re.IGNORECASE)


def _group_reply(conn: sqlite3.Connection, names: Names, row: sqlite3.Row, ask: dict[str, Any]) -> bool:
    # Group labels need not be unique. A per-message thread gives no reply-to evidence.
    space = chat_space_id(row["source_key"])
    if not re.fullmatch(r"chat:spaces/[\w-]+/messages/[^/]+", row["source_key"]):
        return False
    try:
        start = localtime.parse_iso(row["item_timestamp"])
        if ask.get("edited_at"):
            start = max(start, localtime.parse_iso(ask["edited_at"]))
    except ValueError:
        return False
    prefix = f"chat:{space}/messages/"
    nearby = conn.execute(
        "SELECT item_timestamp, payload_json, thread_id FROM raw_items "
        "WHERE source_type = 'chat' AND container = ? AND source_key GLOB ? "
        "AND source_key != ? AND (thread_id = ? OR julianday(item_timestamp) BETWEEN julianday(?) AND julianday(?))",
        (row["container"], prefix + "?*", row["source_key"], row["thread_id"],
         (start - DM_SESSION_GAP).isoformat(), (start + DM_SESSION_GAP).isoformat()),
    )
    # Without a shared thread, only accept a standalone acknowledgement as the very
    # next turn. A competing request or a tie makes even that attribution uncertain.
    candidate = None
    ambiguous = False
    for other in nearby:
        when = localtime.parse_iso(other["item_timestamp"])
        payload = json.loads(other["payload_json"])
        mine = names.sender(payload.get("sender") or "") == "me"
        if mine and when > start and row["thread_id"] and row["thread_id"] == other["thread_id"]:
            return True
        if abs(when - start) > DM_SESSION_GAP:
            continue
        text = names.text(payload.get("text") or "")
        if when <= start:
            if when == start or (not mine and ("@me" in text or "?" in text or _REQUEST_RE.search(text))):
                ambiguous = True
        elif candidate is None or when < candidate[0]:
            candidate = (when, mine, text, other["thread_id"])
        elif when == candidate[0]:
            candidate = (when, False, "", None)
    if ambiguous or not candidate or not candidate[1]:
        return False
    _, _, text, thread = candidate
    if not re.fullmatch(r"(?:ok(?:ay)?|got it|acknowledged|noted|will do|done|on it)[.!]*", text.strip(), re.IGNORECASE):
        return False
    # A second message in the candidate's thread ties it to a different exchange,
    # even if that exchange began before the session window or the group was renamed.
    return not thread or conn.execute(
        "SELECT 1 FROM raw_items WHERE source_type = 'chat' AND thread_id = ? "
        "AND source_key GLOB ? LIMIT 1 OFFSET 1", (thread, prefix + "?*"),
    ).fetchone() is None


def unanswered(db: WorkspaceDB, names: Names, sources: list[str]) -> tuple[str, str, str]:
    """(who, due, quote) of the newest mention or DM behind a task that I have not replied to."""
    with db.connect() as conn:
        marks = ",".join("?" for _ in sources)
        rows = conn.execute(
            f"SELECT * FROM raw_items WHERE source_type = 'chat' AND source_key IN ({marks}) "
            "ORDER BY item_timestamp DESC", sources,
        ).fetchall()
        for row in rows:
            p = json.loads(row["payload_json"])
            who, text = names.sender(p.get("sender") or ""), names.text(p.get("text") or "")
            container = row["container"] or ""
            direct = container.endswith("(DIRECT_MESSAGE)") or (
                container.startswith("DIRECT_MESSAGE:") and not container.endswith(("(GROUP_CHAT)", "(SPACE)"))
            )
            if who == "me" or not (direct or "@me" in text):
                continue
            if not direct and is_unthreaded(container) and not container.endswith("(SPACE)"):
                answered = _group_reply(conn, names, row, p)
            else:
                column = "container" if direct else "thread_id"
                later = conn.execute(
                    f"SELECT payload_json FROM raw_items WHERE source_type = 'chat' AND {column} = ? "
                    "AND item_timestamp > ?", (row[column], row["item_timestamp"]),
                ).fetchall()
                answered = any(names.sender(json.loads(r[0]).get("sender") or "") == "me" for r in later)
            if answered:
                return "", "", ""
            word = _NOW_RE.search(text) if _REQUEST_RE.search(text) else None
            return who, localtime.local_day(row["item_timestamp"]) if word else "", word.group(1) if word else ""
    return "", "", ""


def _asked_by_me(db: WorkspaceDB, names: Names, sources: list[str]) -> bool:
    """Whether the conversation behind an ask was opened by me."""
    if any(s.startswith("transcript:") for s in sources):
        return False
    first = min(sources, key=lambda s: _source_time(db, s))
    p = db.get_raw_item_payload(first) or {}
    sender = p.get("sender") or ""
    return first.startswith("chat:") and names.is_my_sender(names.users.get(sender, sender))


def _same_work(
    db: WorkspaceDB, config: dict[str, Any], task: dict[str, Any], sources: list[str], issues: jira_identity.Issues,
) -> bool:
    def places(keys: list[str]) -> set[str]:
        with db.connect() as conn:
            rows = [
                conn.execute("SELECT thread_id, container FROM raw_items WHERE source_key = ?", (k,)).fetchone()
                for k in keys
            ]
        found = {r["thread_id"] for r in rows if r and r["thread_id"]}
        # A direct message has no threads: a follow-up there rarely repeats the subject.
        return found | {r["container"] for r in rows if r and "DIRECT_MESSAGE" in (r["container"] or "")}

    source_text = _source_texts(db, config, sources, normalized=False)
    if (sid := task.get("source_id") or "").startswith("jira:"):
        key = sid.rsplit("/", 1)[-1].removeprefix("jira:")
        if key in jira_identity.unsupported_keys([source_text]):
            return False
        refs = [r for r in jira_identity.mentioned(source_text) if r.rsplit("/", 1)[-1] == key]
        if refs:
            return all((row := issues.row(r)) is not None and row["source_key"] == sid for r in refs)
        if issues.ambiguous_key(key):
            return False
    if places(task["sources"]) & places(sources):
        return True
    text = _normal(source_text)
    if any(_normal(r) in text for r in task["refs"]):
        return True
    words = {w for w in _normal(task["title"]).split() if len(w) >= 4}
    return len(words & set(text.split())) >= 2


def _valid_due(value: Any) -> bool:
    if not isinstance(value, str) or not _DUE_RE.match(value):
        return False
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


def check(
    db: WorkspaceDB,
    config: dict[str, Any],
    data: dict[str, Any],
    aliases: dict[str, str],
    needs: set[str] = frozenset(),
    *, issues: jira_identity.Issues | None = None,
) -> tuple[dict[str, list[dict[str, Any]]], list[str]]:
    """(entries that passed, errors). Each entry gets its source keys in `sources`."""
    errors: list[str] = []
    issues = issues or jira_identity.Issues(db, config)
    good: dict[str, list[dict[str, Any]]] = {s: [] for s in SECTIONS}
    tasks = {t["id"]: t for t in db.get_tasks()}
    with db.connect() as conn:
        resolvable_note_ids = {
            r["id"]
            for r in conn.execute("SELECT id FROM notes WHERE type IN ('waiting', 'info') AND closed_at IS NULL")
        }
    used: set[str] = set()
    names = Names(db, config)
    rejected: set[str] = set()
    bulk: set[str] = set()

    for section in SECTIONS:
        entries = data.get(section) or []
        if not isinstance(entries, list):
            errors.append(f"{section} must be a list.")
            continue
        for n, raw in enumerate(entries, start=1):
            where = f"{section}[{n}]"
            if not isinstance(raw, dict):
                errors.append(f"{where} must be an object.")
                continue
            entry = dict(raw)
            listed = entry.get("evidence")
            evidence = [a for a in listed if isinstance(a, str)] if isinstance(listed, list) else []
            unknown = [a for a in evidence if a not in aliases]
            if unknown:
                errors.append(f"{where}: unknown aliases {unknown}.")
            known = list(dict.fromkeys(a for a in evidence if a in aliases))
            if not known:
                errors.append(f"{where}: evidence needs at least one alias from this batch.")
                continue
            entry["known_aliases"] = known
            entry["sources"] = list(dict.fromkeys(aliases[a] for a in known))
            entry["why"] = _clean_why(entry.get("why"))

            problem = None
            if section in ("new_tasks", "fyi") and not str(entry.get("title") or "").strip():
                problem = "title is missing."
            elif section == "new_tasks" and entry.get("kind") not in KINDS:
                problem = f"kind must be one of {KINDS}."
            elif section in ("updates", "reopened") and (
                not isinstance(entry.get("id"), str) or entry["id"] not in tasks
            ):
                problem = f"unknown task id '{entry.get('id')}'."
            elif section == "resolved" and (
                not isinstance(entry.get("id"), str)
                or (entry["id"] not in tasks and entry["id"] not in resolvable_note_ids)
            ):
                problem = f"unknown task id '{entry.get('id')}'."
            elif section in ("updates", "reopened") and (tasks[entry["id"]].get("scope") or "work") == "personal":
                problem = f"{entry['id']} is a personal task and cannot be modified by work extraction."
            elif section == "resolved" and entry["id"] in tasks and (tasks[entry["id"]].get("scope") or "work") == "personal":
                problem = f"{entry['id']} is a personal task and cannot be resolved by work extraction."
            elif section == "updates" and tasks[entry["id"]]["status"] in CLOSED_STATUSES:
                problem = f"{entry['id']} is closed. Use reopened, or new_tasks for a new ask."
            elif section == "reopened" and tasks[entry["id"]]["source_id"]:
                problem = f"{entry['id']} is tracked by code and cannot be reopened here."
            elif section == "resolved" and entry["id"] in tasks and tasks[entry["id"]]["source_id"]:
                problem = f"{entry['id']} is tracked by code and cannot be resolved here."
            elif section == "resolved" and entry.get("outcome") not in ("done", "cancelled"):
                problem = "outcome must be 'done' or 'cancelled'."
            elif section == "fyi" and entry.get("type") not in ("announcement", "info", "learning"):
                problem = "type must be 'announcement', 'info' or 'learning'."
            elif section == "waiting_on_others" and not (entry.get("who") and entry.get("what")):
                problem = "who and what are required."
            elif section == "new_tasks" and entry["kind"] != "task" and _asked_by_me(db, names, entry["sources"]):
                problem = (
                    "I am the one asking there, so it is not my task. Use waiting_on_others, or ignore it."
                )
            elif section == "updates" and not _same_work(db, config, tasks[entry["id"]], entry["sources"], issues):
                problem = (
                    f"the evidence does not name {entry['id']}'s work. If it asks something of me, "
                    "it is a new task of its own."
                )
            if problem:
                rejected.update(known)
                errors.append(f"{where}: {problem}")
                continue

            if entry.get("impact") not in (None, *IMPACTS):
                errors.append(f"{where}: impact must be one of {IMPACTS}.")
                entry["impact"] = "none"
            raw_pri = str(entry.get("priority") or "").strip().lower()
            entry["priority"] = raw_pri if raw_pri in PRIORITIES else ""
            if entry.get("due"):
                quote = _normal(str(entry.get("due_quote") or ""))
                if not _valid_due(entry["due"]):
                    errors.append(f"{where}: due must be YYYY-MM-DD or YYYY-MM-DDTHH:MM.")
                    entry["due"] = None
                elif section in ("new_tasks", "updates") and (
                    not quote or quote not in _source_texts(db, config, entry["sources"])
                ):
                    errors.append(f"{where}: due_quote is not found word for word in the evidence.")
                    entry["due"] = None
            if not entry.get("due"):
                entry["due_quote"] = ""
            refs = entry.get("refs") if isinstance(entry.get("refs"), list) else []
            found = find_refs(" ".join(str(r) for r in refs))
            if any("#" not in r for r in found):
                found = jira_identity.bind(found, [str(entry.get("title") or "")])
                messages = [s for s in entry["sources"] if not s.startswith("transcript:")]
                body = _source_texts(db, config, messages, normalized=False)
                found = jira_identity.bind(found, [body]) - jira_identity.unsupported_keys([str(entry.get("title") or ""), body])
            entry["refs"] = sorted(found)
            good[section].append(entry)
            used.update(known)

    ignored = data.get("ignored") or {}
    if not isinstance(ignored, dict):
        errors.append("ignored must be an object of reason -> aliases.")
        ignored = {}
    for reason, listed in ignored.items():
        if reason not in IGNORE_REASONS:
            errors.append(f"ignored: unknown reason '{reason}'.")
            continue
        if not isinstance(listed, list):
            errors.append(f"ignored.{reason} must be a list of aliases.")
            continue
        listed = [a if isinstance(a, str) else str(a) for a in listed]
        unknown = [a for a in listed if a not in aliases]
        if unknown:
            errors.append(f"ignored.{reason}: unknown aliases {unknown[:10]}.")
        bulk.update(a for a in listed if a in aliases)
    work_tasks = {tid: t for tid, t in tasks.items() if (t.get("scope") or "work") != "personal"}
    dismissed, proof_aliases = _check_dismissed(db, data.get("dismissed"), aliases, work_tasks, errors, config, issues)
    blocked = (needs & bulk) - used - dismissed
    for a in sorted(blocked, key=lambda a: (a[0], int(a[1:]))):
        errors.append(
            f"{a} is addressed to me, so it cannot be ignored in bulk. Use it as evidence, "
            "or give it its own entry in dismissed."
        )
    used |= dismissed | proof_aliases | (bulk - blocked)
    missing = sorted(set(aliases) - used - blocked, key=lambda a: (a[0], int(a[1:])))
    if missing:
        errors.append(f"{len(missing)} alias(es) not accounted for: {', '.join(missing)}.")
    # A message behind a rejected entry stays pending even if another entry also cites it.
    good["_used"] = [{"aliases": used - rejected}]
    return good, errors


DISMISS_REASONS = ("done", "past_event", "superseded", "not_mine", "no_ask", "tracked_by_code")


def _check_dismissed(
    db: WorkspaceDB, entries: Any, aliases: dict[str, str], tasks: dict[str, Any], errors: list[str],
    config: dict[str, Any] | None = None, issues: jira_identity.Issues | None = None,
) -> tuple[set[str], set[str]]:
    out: set[str] = set()
    proofs: set[str] = set()
    if not isinstance(entries or [], list):
        errors.append("dismissed must be a list.")
        return out, proofs
    issues = issues or jira_identity.Issues(db, config or {})
    prs = {r["source_key"].split(":", 1)[1].lower() for r in db.get_raw_items("github")}
    known = prs | set(issues.rows)
    # Code opens tasks only for my tickets. An old task's bare ref is not independent
    # evidence that a particular site owns it. PRs may also be tracked via notification mail.
    tracked = prs | {ref for ref, row in issues.rows.items() if row["payload"].get("mine")}
    tracked.update(r.lower() for t in tasks.values() if t["source_id"] for r in t["refs"] if "#" in r)
    for n, e in enumerate(entries or [], start=1):
        where = f"dismissed[{n}]"
        if not isinstance(e, dict) or e.get("a") not in aliases:
            errors.append(f"{where}: unknown alias.")
            continue
        proof = str(e.get("proof") or "").strip()
        named = find_refs(proof)
        if any("#" not in r for r in named):
            # A link in the actual ask disambiguates its key, not a proof link
            # to a different site with the same ticket number.
            source_text = _source_texts(db, config or {}, [aliases[e["a"]]], normalized=False)
            explicit = {r for r in jira_identity.mentioned(source_text) if "://" in r}
            unsupported = jira_identity.unsupported_keys([source_text])
            named = {r for r in named if r.rsplit("/", 1)[-1] not in unsupported}
            named = {r for r in named if "#" in r or
                     all(r.rsplit("/", 1)[-1] != x.rsplit("/", 1)[-1] or issues.resolve(r) == issues.resolve(x)
                         for x in explicit)}
        refs = {r.lower() if "#" in r else issues.resolve(r) for r in named}
        shown = proof in aliases or proof in tasks or proof == "context" or bool(refs & known)
        if e.get("why") not in DISMISS_REASONS:
            errors.append(f"{where}: why must be one of {DISMISS_REASONS}.")
        elif e["why"] == "done" and (not shown or proof == e["a"]):
            errors.append(
                f"{where} ({e['a']}): 'done' needs proof: the alias of the message that shows it, "
                "a task id, a Jira key or PR, or \"context\". Without proof it is a new task."
            )
        elif e["why"] == "tracked_by_code" and not (refs & tracked or proof in tasks):
            errors.append(f"{where} ({e['a']}): 'tracked_by_code' needs the task id, Jira key or PR in proof.")
        else:
            out.add(e["a"])
            if proof in aliases:
                proofs.add(proof)
    return out, proofs


@dataclass
class _MeetingChanges:
    texts: dict[str, str] = field(default_factory=dict)
    meta: dict[str, dict[str, Any]] = field(default_factory=dict)
    receipts: dict[str, Any] = field(default_factory=dict)
    finished: set[str] = field(default_factory=set)
    claimed: set[str] = field(default_factory=set)


def _meeting_receipts(
    conn: sqlite3.Connection, aliases: dict[str, str], versions: dict[str, Any], used: set[str],
) -> _MeetingChanges:
    """Validate every submitted occurrence before writing any effects, including in salvage."""
    changes = _MeetingChanges()
    for source in {s for s in aliases.values() if s.startswith("transcript:")}:
        manifest = versions.get(source)
        if not isinstance(manifest, dict):
            raise PatchError("This meeting batch predates statement tracking. Re-export the pending work.")
        file_id = source.split(":", 1)[1]
        row = conn.execute(
            "SELECT title, status, modified_time, extracted_yaml, exported_batch_id, calendar_series_id "
            "FROM transcripts WHERE file_id = ?",
            (file_id,),
        ).fetchone()
        if not row or row["status"] not in ("extracted", meeting_progress.PARTIAL):
            raise PatchError("This meeting is no longer pending in the exported version. Re-export the pending work.")
        raw_yaml = row["extracted_yaml"] or ""
        items = meeting_items(source, row["modified_time"], raw_yaml)
        revision = items[0].revision
        if manifest["version"] != revision:
            raise PatchError("This meeting's extraction has changed. Re-export the pending work.")
        done = meeting_progress.accepted(conn, row, source, revision)
        ordinals = manifest["ordinals"]
        if done.intersection(ordinals.values()):
            raise PatchError("Another batch already handled part of this meeting slice. Re-export the pending work.")
        changes.texts.update((a, items[i].text) for a, i in ordinals.items())

        try:
            parsed = yaml.safe_load(raw_yaml)
        except yaml.YAMLError:
            parsed = None
        if isinstance(parsed, dict):
            ordinal_entries: list[tuple[str, Any]] = [("summary", parsed.get("summary") or "")]
            for section in ("my_action_items", "waiting_on_others", "decisions", "open_questions"):
                for raw_item in parsed.get(section) or []:
                    ordinal_entries.append((section, raw_item))
            raw_title = _iso_str(parsed.get("meeting_title")) or str(row["title"] or "").strip()
            meeting_when = _iso_str(parsed.get("meeting_date")) if parsed.get("meeting_date") is not None else ""
        else:
            ordinal_entries = [("raw", raw_yaml)]
            raw_title = str(row["title"] or "").strip()
            meeting_when = ""
        where = strip_meeting_title_suffix(raw_title) or raw_title
        if not meeting_when:
            stamps = title_date_stamps(row["title"])
            meeting_when = stamps[0] if len(stamps) == 1 else str(row["modified_time"] or "")
        series_id = str(row["calendar_series_id"] or "").strip()
        doc_link = f"https://docs.google.com/document/d/{file_id}"

        for a, i in ordinals.items():
            section, raw_item = ordinal_entries[i] if i < len(ordinal_entries) else ("raw", items[i].text)
            if section == "my_action_items":
                if isinstance(raw_item, dict):
                    quote = _iso_str(raw_item.get("quote")) or _iso_str(raw_item.get("task"))
                    who = _choose_meeting_who(quote, _iso_str(raw_item.get("requester")))
                else:
                    quote = _iso_str(raw_item)
                    who = _speaker_from_quote(quote)
            elif section == "waiting_on_others":
                if isinstance(raw_item, dict):
                    quote = _iso_str(raw_item.get("quote")) or _iso_str(raw_item.get("item"))
                    who = _choose_meeting_who(quote, _iso_str(raw_item.get("owner")))
                else:
                    quote = _iso_str(raw_item)
                    who = _speaker_from_quote(quote)
            else:
                if isinstance(raw_item, dict):
                    quote = _iso_str(raw_item.get("quote") or raw_item.get("text")) or items[i].text
                    who = _choose_meeting_who(quote, _iso_str(raw_item.get("owner") or raw_item.get("requester")))
                else:
                    quote = _iso_str(raw_item)
                    who = _speaker_from_quote(quote)
            changes.meta[a] = {
                "source": source,
                "type": "meeting",
                "where": where,
                "when": meeting_when,
                "who": who,
                "quote": quote[:500],
                "link": doc_link,
                "calendar_series_id": series_id,
                "ordinal": i,
            }

        newly_done = {i for a, i in ordinals.items() if a in used}
        if newly_done:
            done.update(newly_done)
            changes.receipts[source] = {"version": revision, "accepted": meeting_progress.ranges(done)}
            if row["status"] == "extracted":
                changes.claimed.add(source)
            if done == set(range(len(items))):
                changes.finished.add(source)
    return changes


def source_link(db: WorkspaceDB, source: str) -> str:
    if source.startswith("chat:"):
        with db.connect() as conn:
            row = conn.execute(
                "SELECT thread_id, container FROM raw_items WHERE source_key = ?", (source,)
            ).fetchone()
        parts = source.removeprefix("chat:").split("/")
        space = parts[1] if len(parts) > 1 else ""
        thread = (row["thread_id"] or "").split("/")[-1] if row else ""
        container = (row["container"] or "") if row else ""
        room = "dm" if "DIRECT_MESSAGE" in container else "room"
        return f"https://chat.google.com/{room}/{space}" + (f"/{thread}" if thread else "")
    if source.startswith("gmail:"):
        return f"https://mail.google.com/mail/u/0/#all/{source.split(':', 1)[1]}"
    if source.startswith("transcript:"):
        return f"https://docs.google.com/document/d/{source.split(':', 1)[1]}"
    return ""


def _origin(db: WorkspaceDB, source: str) -> str:
    if source.startswith("transcript:"):
        return "meeting"
    if source.startswith("gmail:"):
        return "email"
    role = (db.get_raw_item_payload(source) or {}).get("channel_role")
    return {"dm": "chat_dm", "group": "chat_group", "announcement": "announcement"}.get(
        role or "", "chat_channel"
    )


def _source_time(db: WorkspaceDB, source: str) -> str:
    table, column, key = "raw_items", "item_timestamp", source
    id_column = "source_key"
    if source.startswith("transcript:"):
        table, column, id_column, key = "transcripts", "modified_time", "file_id", source.split(":", 1)[1]
    with db.connect() as conn:
        row = conn.execute(f"SELECT {column} AS t FROM {table} WHERE {id_column} = ?", (key,)).fetchone()
    return row["t"] if row else utc_now_iso()


def _merge_target(
    entry: dict[str, Any], tasks: list[dict[str, Any]], linked: dict[str, list[str]], taken: set[str], *, match_refs: bool,
) -> dict[str, Any] | None:
    """An open task this ask repeats. One source can hold several asks, so each is used once."""
    # A meeting doc grows: sharing it says nothing about being the same ask.
    ids = {
        tid for s in entry["sources"] if not s.startswith("transcript:") for tid in linked.get(s, [])
    }
    refs = set(entry["refs"])
    for t in tasks:
        if (t.get("scope") or "work") == "personal" or t["status"] in CLOSED_STATUSES or t["kind"] != entry["kind"] or t["id"] in taken:
            continue
        same_title = _normal(t["title"]) == _normal(str(entry["title"]))
        same_refs = (
            match_refs and refs
            and entry["kind"] in ("review", "qa")
            and refs == {r if "#" not in r else r.lower() for r in t["refs"]}
        )
        shares = any(s in linked and t["id"] in linked[s] for s in entry["sources"])
        if t["id"] in ids or same_refs or (same_title and shares):
            return t
    return None


def apply(
    db: WorkspaceDB, config: dict[str, Any], text: str, *, salvage: bool = False, dry_run: bool = False
) -> Report:
    """Strict unless `salvage`: then invalid entries are left out and their items stay pending."""
    data = parse_reply(text)
    batch_id = str(data.get("batch_id") or "")
    row = _batch(db, batch_id)
    aliases = json.loads(row["aliases_json"])
    versions = json.loads(row["versions_json"])
    issues = jira_identity.Issues(db, config)
    good, errors = check(db, config, data, aliases, set(json.loads(row["needs_json"])), issues=issues)
    if errors and not salvage:
        raise PatchError("\n".join(errors))

    report = Report(skipped=errors)
    used: set[str] = good.pop("_used")[0]["aliases"]
    report.unprocessed = len(aliases) - len(used)
    ignored = data.get("ignored")
    if isinstance(ignored, dict):
        report.ignored = len({
            a for reason, entries in ignored.items() if reason in IGNORE_REASONS and isinstance(entries, list)
            for a in entries if isinstance(a, str) and a in used
        })

    tasks = db.get_tasks()
    by_id = {t["id"]: t for t in tasks}
    linked = db.get_source_to_task_map()
    times = {s: _source_time(db, s) for s in aliases.values()}
    prepared = []
    taken: set[str] = set()
    by_refs: dict[tuple[str, str], dict[str, Any]] = {}
    for entry in good["new_tasks"]:
        match_refs = not any("://" not in r and "#" not in r and issues.ambiguous_key(r) for r in entry["refs"])
        target = _merge_target(entry, tasks, linked, taken, match_refs=match_refs)
        if target is not None:
            taken.add(target["id"])
        elif match_refs and entry["refs"] and entry["kind"] in ("review", "qa"):
            twin = by_refs.setdefault((entry["kind"], "|".join(entry["refs"])), entry)
            if twin is not entry:
                twin["sources"] = list(dict.fromkeys(twin["sources"] + entry["sources"]))
                twin["known_aliases"] = list(dict.fromkeys(twin.get("known_aliases", []) + entry.get("known_aliases", [])))
                for key in ("waiting", "due", "why"):
                    if entry.get(key) and not twin.get(key):
                        twin[key] = entry[key]
                        if key == "due":
                            twin["due_quote"] = entry["due_quote"]
                continue
        first = entry["sources"][0]
        prepared.append((entry, target, source_link(db, first), _origin(db, first)))
    names = Names(db, config)
    # Who waits is visible in the chat, so it does not depend on the model noticing.
    for entry in [e for e, *_ in prepared] + good["updates"]:
        who, due, quote = unanswered(db, names, entry["sources"])
        entry["waiting"] = entry.get("waiting") or who
        if due and not entry.get("due"):
            entry["due"], entry["due_quote"] = due, quote
    note_links = {s: source_link(db, s) for s in aliases.values()}

    if dry_run:
        with db.connect() as conn:
            _meeting_receipts(conn, aliases, versions, used)
        report.added = [e["title"] for e, t, *_ in prepared if t is None]
        report.updated = [t["id"] for _, t, *_ in prepared if t] + [e["id"] for e in good["updates"]]
        report.closed = [e["id"] for e in good["resolved"]]
        report.reopened = [e["id"] for e in good["reopened"]]
        return report

    now = utc_now_iso()
    with db.connect() as conn:
        # Serialize receipt validation with the effects/marker, even for two outstanding exports.
        conn.execute("BEGIN IMMEDIATE")
        if conn.execute("SELECT 1 FROM patch_logs WHERE batch_id = ?", (batch_id,)).fetchone():
            raise PatchError(f"Batch '{batch_id}' was already applied.")
        meetings = _meeting_receipts(conn, aliases, versions, used)
        texts = meetings.texts
        backup = db.create_backup(tag=batch_id)
        raw_cache: dict[str, sqlite3.Row | None] = {}

        def _raw_row(src: str) -> sqlite3.Row | None:
            if src not in raw_cache:
                raw_cache[src] = conn.execute(
                    "SELECT source_type, container, thread_id, item_timestamp, payload_json "
                    "FROM raw_items WHERE source_key = ?",
                    (src,),
                ).fetchone()
            return raw_cache[src]

        def build_evidence(entry: dict[str, Any]) -> list[dict[str, Any]]:
            why = _clean_why(entry.get("why"))
            fallback_who = str(entry.get("asked_by") or entry.get("who") or "").strip()
            built: list[dict[str, Any]] = []
            for alias in entry.get("known_aliases") or ():
                src = aliases.get(alias)
                if not src:
                    continue
                if src.startswith("transcript:"):
                    meta = meetings.meta.get(alias)
                    if meta is None:
                        continue
                    ev: dict[str, Any] = {
                        "source": src,
                        "type": "meeting",
                        "where": meta["where"],
                        "when": meta["when"],
                        "who": meta["who"] or fallback_who,
                        "quote": meta["quote"],
                        "link": meta["link"],
                    }
                    if why:
                        ev["why"] = why
                    if meta.get("calendar_series_id"):
                        ev["calendar_series_id"] = meta["calendar_series_id"]
                    if meta.get("ordinal") is not None:
                        ev["ordinal"] = meta["ordinal"]
                    built.append(ev)
                else:
                    raw = _raw_row(src)
                    p = json.loads(raw["payload_json"]) if raw and raw["payload_json"] else {}
                    stype = str(raw["source_type"]) if raw else src.split(":", 1)[0]
                    when_val = str(raw["item_timestamp"] or "") if raw else ""
                    link_val = note_links.get(src, "")
                    if stype == "chat" or src.startswith("chat:"):
                        who_val = names.sender(str(p.get("sender") or ""))
                        quote_val = re.sub(r"\s+", " ", names.text(str(p.get("text") or ""))).strip()[:300]
                        where_val = str(raw["container"] or "") if raw else ""
                        ev_type = "chat"
                    elif stype == "gmail" or src.startswith("gmail:"):
                        who_val = str(p.get("from") or "").strip()
                        quote_val = re.sub(r"\s+", " ", str(p.get("body") or "")).strip()[:300]
                        where_val = str(p.get("subject") or "").strip()
                        ev_type = "gmail"
                    else:
                        who_val = str(p.get("sender") or p.get("from") or p.get("author") or p.get("organizer") or "").strip()
                        quote_val = re.sub(r"\s+", " ", str(p.get("text") or p.get("body") or p.get("description") or "")).strip()[:300]
                        where_val = str(p.get("title") or p.get("subject") or (raw["container"] if raw else "") or "").strip()
                        ev_type = stype
                    ev = {
                        "source": src,
                        "type": ev_type,
                        "where": where_val,
                        "when": when_val,
                        "who": who_val,
                        "quote": quote_val,
                        "link": link_val,
                    }
                    if why:
                        ev["why"] = why
                    built.append(ev)
            return merge_evidence([], built)

        def touch(tid: str, entry: dict[str, Any]) -> None:
            t = by_id[tid]
            t["sources"] = list(dict.fromkeys(t["sources"] + entry["sources"]))
            t["evidence"] = merge_evidence(t.get("evidence") or [], build_evidence(entry))
            t["last_activity"] = max([t["last_activity"], *(times[s] for s in entry["sources"])])
            new_title = str(entry.get("title") or "").strip()
            if new_title and not t["source_id"] and not t.get("user_title"):
                t["title"] = new_title
            # A date I wrote on the page wins, and an invite's date is its start.
            if entry.get("due") and not t["facts"].get("my_due") and t["kind"] != "rsvp":
                t["due_date"], t["due_quote"] = entry["due"], entry["due_quote"]
                t["facts"]["ai_due"] = True
            if entry.get("waiting"):
                t["waiting_on_me"] = str(entry["waiting"])
                t["facts"]["ai_waiting"] = True
            if entry.get("impact") not in (None, "none"):
                t["impact"] = entry["impact"]
            if entry.get("priority") in PRIORITIES and not t.get("user_priority"):
                t["priority"] = entry["priority"]
            conn.execute(
                "UPDATE tasks SET title = ?, sources_json = ?, evidence_json = ?, last_activity = ?, due_date = ?, due_quote = ?, "
                "waiting_on_me = ?, impact = ?, priority = ?, facts_json = ?, updated_at = ? WHERE id = ?",
                (t["title"], json.dumps(t["sources"]), json.dumps(t["evidence"], ensure_ascii=False), t["last_activity"],
                 t["due_date"], t["due_quote"], t["waiting_on_me"], t["impact"], t.get("priority") or "",
                 json.dumps(t["facts"]), now, tid),
            )

        for entry, target, link, origin in prepared:
            if target is not None:
                touch(target["id"], entry)
                report.updated.append(target["id"])
                continue
            tid = db.allocate_task_id(conn)
            stamps = [times[s] for s in entry["sources"]]
            ev_list = build_evidence(entry)
            conn.execute(
                "INSERT INTO tasks (id, title, project, origin, category, kind, status, priority, due_date, "
                "due_quote, requester, waiting_on_me, impact, refs_json, link, sources_json, evidence_json, "
                "first_seen, last_activity, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (tid, str(entry["title"]).strip(), str(entry.get("project") or "General"), origin,
                 _CATEGORY.get(entry["kind"], "action"), entry["kind"], entry.get("priority") or "", entry.get("due"),
                 entry["due_quote"], str(entry.get("asked_by") or ""), str(entry.get("waiting") or ""),
                 entry.get("impact") or "none", json.dumps(entry["refs"]), link,
                 json.dumps(list(dict.fromkeys(entry["sources"]))), json.dumps(ev_list, ensure_ascii=False),
                 min(stamps), max(stamps), now, now),
            )
            report.added.append(f"{tid} {entry['title']}")

        for entry in good["updates"]:
            touch(entry["id"], entry)
            report.updated.append(entry["id"])
        for entry in good["resolved"]:
            if entry["id"] not in by_id:
                conn.execute(
                    "UPDATE notes SET closed_at = ? WHERE id = ? AND type IN ('waiting', 'info') AND closed_at IS NULL",
                    (now, entry["id"]),
                )
                kind_label = "info" if entry["id"].startswith("I-") else "waiting"
                report.closed.append(f"{entry['id']} ({kind_label})")
                continue
            t = by_id[entry["id"]]
            touch(entry["id"], entry)
            if t["status"] in CLOSED_STATUSES:
                continue
            conn.execute(
                "UPDATE tasks SET status = ?, outcome = ?, completed_at = ?, closed_by = 'source' "
                "WHERE id = ?",
                ("completed" if entry["outcome"] == "done" else "cancelled",
                 str(entry.get("reason") or ""), now, entry["id"]),
            )
            report.closed.append(f"{entry['id']} {t['title']}")
        for entry in good["reopened"]:
            t = by_id[entry["id"]]
            touch(entry["id"], entry)
            if t["source_id"] or t["status"] not in CLOSED_STATUSES:
                continue
            conn.execute(
                "UPDATE tasks SET status = 'open', outcome = '', completed_at = NULL, closed_by = '' WHERE id = ?",
                (entry["id"],),
            )
            report.reopened.append(f"{entry['id']} {t['title']}")

        def note(prefix: str, kind: str, title: str, entry: dict[str, Any], who: str, link: str) -> None:
            if kind == "waiting":
                same = ("who = ? AND title = ? AND closed_at IS NULL", (who, title))
            elif kind == "learning" and entry.get("url"):
                same = ("link = ?", (link,))
            else:
                same = ("title = ? AND link = ?", (title, link))
            if conn.execute(
                f"SELECT 1 FROM notes WHERE type = ? AND {same[0]}", (kind, *same[1])
            ).fetchone():
                return
            conn.execute(
                "INSERT INTO notes (id, type, title, who, due, link, sources_json, evidence_json, first_seen) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (db.allocate_note_id(conn, prefix), kind, title, who, entry.get("due"), link,
                 json.dumps(list(dict.fromkeys(entry["sources"]))),
                 json.dumps(build_evidence(entry), ensure_ascii=False), now),
            )
            report.notes += 1

        for entry in good["fyi"]:
            prefix = {"learning": "L", "info": "I"}.get(entry["type"], "F")
            url = str(entry.get("url") or "")
            link = url if url.startswith(("https://", "http://")) else note_links[entry["sources"][0]]
            note(prefix, entry["type"], str(entry["title"]).strip(), entry, "", link)
        for entry in good["waiting_on_others"]:
            # Meeting notes list everyone's promises: mine are the ones that name me.
            if all(s.startswith("transcript:") for s in entry["sources"]) and not any(
                names.named_in(texts[a]) for a in entry.get("known_aliases") or () if a in texts
            ):
                continue
            note("W", "waiting", str(entry["what"]).strip(), entry, str(entry["who"]),
                 note_links[entry["sources"][0]])

        # Older outstanding exports had no occurrence manifest, so we cannot
        # prove any of their aliases disjoint. Unrelated exports remain usable.
        meeting_progress.supersede_legacy(conn, meetings.claimed)
        for source in meetings.receipts:
            conn.execute(
                "UPDATE transcripts SET status = ?, exported_batch_id = ? WHERE file_id = ?",
                ("bundled" if source in meetings.finished else meeting_progress.PARTIAL, batch_id, source.split(":", 1)[1]),
            )
        open_raw = {s for a, s in aliases.items() if a not in used}
        for source in {aliases[a] for a in used if not aliases[a].startswith("transcript:")} - open_raw:
            conn.execute(
                "UPDATE raw_items SET processed = 1, exported_batch_id = ? "
                "WHERE source_key = ? AND modified_token = ?",
                (batch_id, source, versions[source]),
            )
        conn.execute(
            "INSERT INTO patch_logs (batch_id, applied_at, backup_path, patch_yaml, summary_json) "
            "VALUES (?, ?, ?, ?, ?)",
            (batch_id, now, str(backup), json.dumps(data, ensure_ascii=False),
             json.dumps({"added": len(report.added), "updated": len(report.updated),
                         "closed": len(report.closed), "ignored": report.ignored,
                         "unprocessed": report.unprocessed, "skipped": errors,
                         **({"meetings": meetings.receipts} if meetings.receipts else {})})),
        )
    return report
