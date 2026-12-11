from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any, Iterable

import yaml

from core import localtime, meeting_progress
from core.meeting_progress import WorkKey
from core.db import WorkspaceDB

OUTPUT_TOKENS_PER_ITEM = 30
CLUSTER_SHARE = 0.25
DM_SESSION_GAP = timedelta(hours=4)

_PR_URL_RE = re.compile(r"github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)", re.IGNORECASE)
_PR_QUALIFIED_RE = re.compile(r"(?<![\w./-])([\w.-]+/[\w.-]+)#(\d+)\b")
_JIRA_RE = re.compile(r"\b([A-Z][A-Z0-9]{1,9}-\d+)\b")


def find_refs(text: str) -> set[str]:
    refs = {f"{r}#{n}".lower() for r, n in _PR_URL_RE.findall(text) + _PR_QUALIFIED_RE.findall(text)}
    return refs | set(_JIRA_RE.findall(text))


def estimate_tokens(text: str) -> int:
    return len(text) // 3 + 1


@dataclass
class Item:
    source_key: str
    timestamp: str
    sender: str
    text: str
    extra: dict[str, Any] = field(default_factory=dict)

    # Positions are internal; the model and saved tasks still see canonical source identities.
    revision: str = ""
    ordinal: int | None = None

    @property
    def work_key(self) -> WorkKey:
        return self.source_key if self.ordinal is None else (self.source_key, self.revision, self.ordinal)

    @property
    def tokens(self) -> int:
        return estimate_tokens(self.text + self.sender + str(self.extra or "")) + 25


@dataclass
class Group:
    kind: str
    key: str
    header: dict[str, Any]
    items: list[Item]

    @property
    def tokens(self) -> int:
        return sum(i.tokens for i in self.items) + estimate_tokens(str(self.header)) + 20

    @property
    def last(self) -> str:
        return max(i.timestamp for i in self.items)

    @property
    def refs(self) -> set[str]:
        return set().union(*(find_refs(f"{i.text} {i.extra}") for i in self.items))


@dataclass
class Chunk:
    clusters: list[list[Group]]

    @property
    def groups(self) -> list[Group]:
        return [g for c in self.clusters for g in c]

    @property
    def keys(self) -> set[WorkKey]:
        return {i.work_key for g in self.groups for i in g.items}


def is_unthreaded(container: str) -> bool:
    return container.startswith(("DIRECT_MESSAGE:", "GROUP_CHAT:")) or container.endswith(
        ("(DIRECT_MESSAGE)", "(GROUP_CHAT)")
    )


def _in_window(ts: str, from_iso: str | None, to_iso: str | None) -> bool:
    return (not from_iso or ts >= from_iso) and (not to_iso or ts < to_iso)


def _chat_item(row: dict[str, Any]) -> Item:
    p = row["payload"]
    extra = {"attachments": p["attachments"]} if p.get("attachments") else {}
    if is_unthreaded(row["container"] or ""):
        extra["thread"] = row["thread_id"] or ""
    return Item(row["source_key"], row["item_timestamp"], p.get("sender") or "", p.get("text") or "", extra)


def meeting_items(source: str, when: str, text: str) -> list[Item]:
    """One item per statement, so that no action item hides behind another."""
    data = yaml.safe_load(text)
    revision = meeting_progress.version(when, text)
    if not isinstance(data, dict):
        return [Item(source, when, "", text, revision=revision, ordinal=0)]
    items = [Item(source, when, "", str(data.get("summary") or ""), {"section": "summary"}, revision, 0)]
    for section in ("my_action_items", "waiting_on_others", "decisions", "open_questions"):
        for entry in data.get(section) or []:
            body = yaml.safe_dump(entry, allow_unicode=True, sort_keys=False, width=1000)
            items.append(Item(source, when, "", body.removesuffix("...\n").strip(), {"section": section},
                              revision, len(items)))
    return items


def build_groups(
    db: WorkspaceDB,
    *,
    from_iso: str | None = None,
    to_iso: str | None = None,
    exclude: Iterable[WorkKey] = (),
) -> list[Group]:
    excluded = set(exclude)
    groups: dict[tuple[str, str], Group] = {}
    session_of: dict[str, tuple[str, Any]] = {}

    for row in db.get_raw_items("chat", "gmail"):
        ts = row["item_timestamp"]
        if row["processed"] or row["source_key"] in excluded or not _in_window(ts, from_iso, to_iso):
            continue
        payload = row["payload"]
        if row["source_type"] == "gmail":
            key = ("email", row["thread_id"] or row["source_key"])
            header = {"subject": payload.get("subject", "")}
            item = Item(
                row["source_key"], ts, payload.get("from", ""), payload.get("body", ""),
                {k: payload[k] for k in ("to", "cc", "attachments") if payload.get(k)},
            )
        else:
            container = row["container"] or "Chat"
            if is_unthreaded(container):
                # Every message in a DM is its own thread: a conversation is a run of them.
                when = localtime.parse_iso(ts)
                start, last = session_of.get(container, ("", None))
                if last is None or when - last > DM_SESSION_GAP:
                    start = row["source_key"]
                session_of[container] = (start, when)
                key = ("chat", f"{container}|{start}")
            else:
                key = ("chat", row["thread_id"] or row["source_key"])
            header = {"space": container, "channel_role": payload.get("channel_role") or "general"}
            if payload.get("project"):
                header["project"] = payload["project"]
            item = _chat_item(row)
        group = groups.setdefault(key, Group(key[0], key[1], header, []))
        group.items.append(item)

    with db.connect() as conn:
        for m in conn.execute(
            "SELECT file_id, title, modified_time, extracted_yaml, status, exported_batch_id FROM transcripts "
            "WHERE status IN ('extracted', ?)", (meeting_progress.PARTIAL,),
        ):
            source = f"transcript:{m['file_id']}"
            if source in excluded or not _in_window(m["modified_time"], from_iso, to_iso):
                continue
            items = meeting_items(source, m["modified_time"], m["extracted_yaml"] or "")
            done = meeting_progress.accepted(conn, m, source, items[0].revision)
            pending = [i for i in items if i.ordinal not in done and i.work_key not in excluded]
            if pending:
                groups[("meeting", m["file_id"])] = Group("meeting", m["file_id"], {"title": m["title"]}, pending)
    return list(groups.values())


def build_clusters(groups: list[Group], limit: int) -> list[list[Group]]:
    """Joins groups about the same PR or issue, up to `limit` tokens, ordered by latest message."""
    parent = list(range(len(groups)))
    size = [g.tokens for g in groups]

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    by_ref: dict[str, list[int]] = {}
    for i, g in enumerate(groups):
        for ref in g.refs:
            by_ref.setdefault(ref, []).append(i)
    for ref in sorted(by_ref):
        members = sorted(by_ref[ref], key=lambda i: groups[i].last)
        for a, b in zip(members, members[1:]):
            ra, rb = find(a), find(b)
            if ra != rb and size[ra] + size[rb] <= limit:
                parent[rb] = ra
                size[ra] += size[rb]

    clusters: dict[int, list[Group]] = {}
    for i, g in enumerate(groups):
        clusters.setdefault(find(i), []).append(g)
    out = [sorted(c, key=lambda g: (g.last, g.key)) for c in clusters.values()]
    return sorted(out, key=lambda c: (max(g.last for g in c), c[0].key))


def _cost(groups: list[Group]) -> tuple[int, int]:
    return (
        sum(g.tokens for g in groups),
        sum(len(g.items) for g in groups) * OUTPUT_TOKENS_PER_ITEM,
    )


def _first_piece(group: Group, max_in: int, max_out: int) -> Group:
    piece = Group(group.kind, group.key, group.header, [])
    for item in sorted(group.items, key=lambda i: i.timestamp):
        piece.items.append(item)
        used_in, used_out = _cost([piece])
        if len(piece.items) > 1 and (used_in > max_in or used_out > max_out):
            piece.items.pop()
            break
    return piece


def next_chunk(groups: list[Group], max_in: int, max_out: int) -> Chunk | None:
    if not groups:
        return None
    taken: list[list[Group]] = []
    used_in = used_out = 0
    for cluster in build_clusters(groups, int(max_in * CLUSTER_SHARE)):
        c_in, c_out = _cost(cluster)
        if used_in + c_in <= max_in and used_out + c_out <= max_out:
            taken.append(cluster)
            used_in += c_in
            used_out += c_out
            continue
        if not taken:
            # Nothing smaller to send: separate the cluster, then cut the group itself.
            first = cluster[0]
            f_in, f_out = _cost([first])
            fits = f_in <= max_in and f_out <= max_out
            taken.append([first if fits else _first_piece(first, max_in, max_out)])
        break
    return Chunk(taken)


def plan_chunks(groups: list[Group], max_in: int, max_out: int) -> list[Chunk]:
    remaining = list(groups)
    chunks: list[Chunk] = []
    while (chunk := next_chunk(remaining, max_in, max_out)) is not None:
        chunks.append(chunk)
        remaining = without_keys(remaining, chunk.keys)
    return chunks


def without_keys(groups: list[Group], keys: set[WorkKey]) -> list[Group]:
    out = []
    for g in groups:
        items = [i for i in g.items if i.work_key not in keys]
        if items:
            out.append(Group(g.kind, g.key, g.header, items))
    return out


def context_before(db: WorkspaceDB, group: Group, limit: int) -> list[dict[str, Any]]:
    """Thread start plus the newest earlier messages, read-only."""
    if group.kind == "meeting" or limit <= 0:
        return []
    source_type = "gmail" if group.kind == "email" else "chat"
    unthreaded = source_type == "chat" and is_unthreaded(str(group.header.get("space", "")))
    column = "container" if unthreaded else "thread_id"
    value = group.header["space"] if unthreaded else group.key
    first = min(i.timestamp for i in group.items)
    own = {i.source_key for i in group.items}
    with db.connect() as conn:
        rows = conn.execute(
            f"SELECT source_key FROM raw_items WHERE source_type = ? AND {column} = ? "
            "AND item_timestamp <= ? ORDER BY item_timestamp, source_key",
            (source_type, value, first),
        ).fetchall()
    keys = [r["source_key"] for r in rows if r["source_key"] not in own]
    if not keys:
        return []
    picked = keys[-limit:] if unthreaded else [keys[0], *[k for k in keys[1:]][-(limit - 1) :]] if limit > 1 else keys[:1]
    out = []
    with db.connect() as conn:
        for key in dict.fromkeys(picked):
            row = conn.execute("SELECT * FROM raw_items WHERE source_key = ?", (key,)).fetchone()
            payload = yaml.safe_load(row["payload_json"])
            out.append(
                {
                    "time": localtime.local_minute(row["item_timestamp"]),
                    "from": payload.get("sender") or payload.get("from") or "",
                    "text": (payload.get("text") or payload.get("body") or "")[:500],
                }
            )
    return out
