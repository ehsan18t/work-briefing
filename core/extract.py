from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Iterable

from connectors.chat import load_chat_users
from core import localtime
from core.db import CLOSED_STATUSES, WorkspaceDB, utc_now_iso
from core.groups import Chunk, Group, context_before, find_refs
from core.prompts import BRIEFING_RULES, IGNORE_REASONS

KINDS = ("reply", "review", "qa", "task")
IMPACTS = ("production", "release", "blocks", "none")
PREFIX = {"chat": "c", "email": "e", "meeting": "m"}
_CATEGORY = {"review": "pr_review", "qa": "qa"}
_DUE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$")
_MENTION_RE = re.compile(r"<(users/[\w-]+)>")
SECTIONS = ("new_tasks", "updates", "resolved", "reopened", "fyi", "waiting_on_others")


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


class Names:
    def __init__(self, db: WorkspaceDB, config: dict[str, Any]):
        user = config.get("user", {})
        self.users = load_chat_users(db, config)
        self.me = {str(user.get("name", "")).lower(), str(user.get("email", "")).lower()} - {""}

    def is_me(self, name: str) -> bool:
        low = name.lower().strip()
        return low in self.me or any("@" in m and f"<{m}>" in low for m in self.me)

    def sender(self, name: str) -> str:
        name = self.users.get(name, name)
        return "me" if self.is_me(name) else name

    def text(self, text: str) -> str:
        def swap(m: re.Match[str]) -> str:
            name = self.users.get(m.group(1), "")
            return "@me" if self.is_me(name) else f"@{name or 'someone'}"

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


def build_prompt(
    db: WorkspaceDB, config: dict[str, Any], batch_id: str, groups: list[Group]
) -> tuple[str, dict[str, str]]:
    names = Names(db, config)
    limit = int(config.get("chat", {}).get("thread_context_messages", 3))
    aliases: dict[str, str] = {}
    counts = dict.fromkeys(PREFIX.values(), 0)
    blocks = []
    for g in groups:
        block: dict[str, Any] = {"type": g.kind, **g.header}
        context = [
            {**c, "from": names.sender(c["from"]), "text": names.text(c["text"])}
            for c in context_before(db, g, limit)
        ]
        if context:
            block["context_readonly"] = context
        messages = []
        for item in sorted(g.items, key=lambda i: (i.timestamp, i.source_key)):
            prefix = PREFIX[g.kind]
            counts[prefix] += 1
            alias = f"{prefix}{counts[prefix]}"
            aliases[alias] = item.source_key
            message = {"a": alias, "time": localtime.local_minute(item.timestamp)}
            if item.sender:
                message["from"] = names.sender(item.sender)
            messages.append({**message, "text": names.text(item.text), **item.extra})
        block["messages"] = messages
        blocks.append(block)

    user = config.get("user", {})
    history = int(config["storage"].get("completed_history_days", 30))
    data = {
        "batch_id": batch_id,
        "today": localtime.today(),
        "me": {"name": user.get("name"), "aliases": user.get("aliases", []), "email": user.get("email")},
        "my_projects": config.get("projects") or [],
        "open_tasks": [_task_view(t) for t in db.get_active_tasks()],
        "recently_closed": [
            {"id": t["id"], "title": t["title"], "outcome": t["outcome"]}
            for t in db.get_completed_tasks_window(days=history)
            if not t["source_id"]
        ],
        "groups": blocks,
    }
    return BRIEFING_RULES + json.dumps(data, ensure_ascii=False, separators=(",", ":")), aliases


def fit_chunk(
    db: WorkspaceDB,
    config: dict[str, Any],
    chunk: Chunk,
    *,
    limit: int,
    count_tokens: Callable[[str], int],
) -> tuple[str, str]:
    """Drops whole clusters from the end until the finished prompt fits, then stores the batch."""
    base = "B-" + datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")[:-3]
    clusters = list(chunk.clusters)
    while True:
        prompt, aliases = build_prompt(db, config, base, [g for c in clusters for g in c])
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
        else:
            print("       [chunk] One item alone exceeds the input budget, sending it anyway.")
            break
    with db.connect() as conn:
        conn.execute(
            "INSERT INTO batches(id, aliases_json, versions_json, created_at) VALUES (?, ?, ?, ?)",
            (base, json.dumps(aliases), json.dumps(_versions(conn, aliases.values())), utc_now_iso()),
        )
    return base, prompt


def _versions(conn: Any, sources: Iterable[str]) -> dict[str, str]:
    out = {}
    for source in sources:
        if source.startswith("transcript:"):
            sql, key = "SELECT modified_time FROM transcripts WHERE file_id = ?", source.split(":", 1)[1]
        else:
            sql, key = "SELECT modified_token FROM raw_items WHERE source_key = ?", source
        row = conn.execute(sql, (key,)).fetchone()
        out[source] = row[0] if row else ""
    return out


def get_batch(db: WorkspaceDB, batch_id: str) -> dict[str, str]:
    with db.connect() as conn:
        row = conn.execute("SELECT aliases_json FROM batches WHERE id = ?", (batch_id,)).fetchone()
    if not row:
        raise PatchError(f"Unknown batch_id '{batch_id}'. Copy it exactly from the prompt.")
    if db.is_batch_applied(batch_id):
        raise PatchError(f"Batch '{batch_id}' was already applied.")
    return json.loads(row["aliases_json"])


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


def _source_texts(db: WorkspaceDB, config: dict[str, Any], sources: list[str]) -> str:
    names = Names(db, config)
    out = []
    for src in sources:
        if src.startswith("transcript:"):
            row = db.get_transcript_by_id(src.split(":", 1)[1]) or {}
            out.append(row.get("extracted_yaml") or "")
        else:
            p = db.get_raw_item_payload(src) or {}
            out.append(" ".join(str(p.get(k) or "") for k in ("text", "subject", "body")))
    return _normal(names.text(" ".join(out)))


def _valid_due(value: Any) -> bool:
    if not isinstance(value, str) or not _DUE_RE.match(value):
        return False
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


def check(
    db: WorkspaceDB, config: dict[str, Any], data: dict[str, Any], aliases: dict[str, str]
) -> tuple[dict[str, list[dict[str, Any]]], list[str]]:
    """(entries that passed, errors). Each entry gets its source keys in `sources`."""
    errors: list[str] = []
    good: dict[str, list[dict[str, Any]]] = {s: [] for s in SECTIONS}
    tasks = {t["id"]: t for t in db.get_tasks()}
    used: set[str] = set()
    rejected: set[str] = set()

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
            known = [a for a in evidence if a in aliases]
            if not known:
                errors.append(f"{where}: evidence needs at least one alias from this batch.")
                continue
            entry["sources"] = [aliases[a] for a in known]

            problem = None
            if section in ("new_tasks", "fyi") and not str(entry.get("title") or "").strip():
                problem = "title is missing."
            elif section == "new_tasks" and entry.get("kind") not in KINDS:
                problem = f"kind must be one of {KINDS}."
            elif section in ("updates", "resolved", "reopened") and (
                not isinstance(entry.get("id"), str) or entry["id"] not in tasks
            ):
                problem = f"unknown task id '{entry.get('id')}'."
            elif section == "updates" and tasks[entry["id"]]["status"] in CLOSED_STATUSES:
                problem = f"{entry['id']} is closed. Use reopened, or new_tasks for a new ask."
            elif section == "reopened" and tasks[entry["id"]]["source_id"]:
                problem = f"{entry['id']} is tracked by code and cannot be reopened here."
            elif section == "resolved" and tasks[entry["id"]]["source_id"]:
                problem = f"{entry['id']} is tracked by code and cannot be resolved here."
            elif section == "resolved" and entry.get("outcome") not in ("done", "cancelled"):
                problem = "outcome must be 'done' or 'cancelled'."
            elif section == "fyi" and entry.get("type") not in ("announcement", "learning"):
                problem = "type must be 'announcement' or 'learning'."
            elif section == "waiting_on_others" and not (entry.get("who") and entry.get("what")):
                problem = "who and what are required."
            if problem:
                rejected.update(known)
                errors.append(f"{where}: {problem}")
                continue

            if entry.get("impact") not in (None, *IMPACTS):
                errors.append(f"{where}: impact must be one of {IMPACTS}.")
                entry["impact"] = "none"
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
            entry["refs"] = sorted(find_refs(" ".join(str(r) for r in refs)))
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
        used.update(a for a in listed if a in aliases)

    missing = sorted(set(aliases) - used, key=lambda a: (a[0], int(a[1:])))
    if missing:
        errors.append(f"{len(missing)} alias(es) not accounted for: {', '.join(missing)}.")
    # A message behind a rejected entry stays pending even if another entry also cites it.
    good["_used"] = [{"aliases": used - rejected}]
    return good, errors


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
    entry: dict[str, Any], tasks: list[dict[str, Any]], linked: dict[str, list[str]], taken: set[str]
) -> dict[str, Any] | None:
    """An open task this ask repeats. One source can hold several asks, so each is used once."""
    # A meeting doc grows: sharing it says nothing about being the same ask.
    ids = {
        tid for s in entry["sources"] if not s.startswith("transcript:") for tid in linked.get(s, [])
    }
    refs = set(entry["refs"])
    for t in tasks:
        if t["status"] in CLOSED_STATUSES or t["kind"] != entry["kind"] or t["id"] in taken:
            continue
        same_title = _normal(t["title"]) == _normal(str(entry["title"]))
        same_refs = (
            refs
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
    aliases = get_batch(db, batch_id)
    good, errors = check(db, config, data, aliases)
    if errors and not salvage:
        raise PatchError("\n".join(errors))

    report = Report(skipped=errors)
    used: set[str] = good.pop("_used")[0]["aliases"]
    report.unprocessed = len(aliases) - len(used)
    listed = {a for v in (data.get("ignored") or {}).values() if isinstance(v, list) for a in v if isinstance(a, str) and a in aliases} if isinstance(data.get("ignored"), dict) else set()
    report.ignored = len(listed)

    tasks = db.get_tasks()
    by_id = {t["id"]: t for t in tasks}
    linked = db.get_source_to_task_map()
    times = {s: _source_time(db, s) for s in aliases.values()}
    prepared = []
    taken: set[str] = set()
    by_refs: dict[tuple[str, str], dict[str, Any]] = {}
    for entry in good["new_tasks"]:
        target = _merge_target(entry, tasks, linked, taken)
        if target is not None:
            taken.add(target["id"])
        elif entry["refs"] and entry["kind"] in ("review", "qa"):
            twin = by_refs.setdefault((entry["kind"], "|".join(entry["refs"])), entry)
            if twin is not entry:
                twin["sources"] = list(dict.fromkeys(twin["sources"] + entry["sources"]))
                for key in ("waiting", "due"):
                    if entry.get(key) and not twin.get(key):
                        twin[key] = entry[key]
                        if key == "due":
                            twin["due_quote"] = entry["due_quote"]
                continue
        first = entry["sources"][0]
        prepared.append((entry, target, source_link(db, first), _origin(db, first)))
    note_links = {s: source_link(db, s) for s in aliases.values()}

    if dry_run:
        report.added = [e["title"] for e, t, *_ in prepared if t is None]
        report.updated = [t["id"] for _, t, *_ in prepared if t] + [e["id"] for e in good["updates"]]
        report.closed = [e["id"] for e in good["resolved"]]
        report.reopened = [e["id"] for e in good["reopened"]]
        return report

    backup = db.create_backup(tag=batch_id)
    now = utc_now_iso()
    with db.connect() as conn:

        def touch(tid: str, entry: dict[str, Any]) -> None:
            t = by_id[tid]
            t["sources"] = list(dict.fromkeys(t["sources"] + entry["sources"]))
            t["last_activity"] = max([t["last_activity"], *(times[s] for s in entry["sources"])])
            # A date I wrote on the page wins, and an invite's date is its start.
            if entry.get("due") and not t["facts"].get("my_due") and t["kind"] != "rsvp":
                t["due_date"], t["due_quote"] = entry["due"], entry["due_quote"]
                t["facts"]["ai_due"] = True
            if entry.get("waiting"):
                t["waiting_on_me"] = str(entry["waiting"])
                t["facts"]["ai_waiting"] = True
            if entry.get("impact") not in (None, "none"):
                t["impact"] = entry["impact"]
            conn.execute(
                "UPDATE tasks SET sources_json = ?, last_activity = ?, due_date = ?, due_quote = ?, "
                "waiting_on_me = ?, impact = ?, facts_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(t["sources"]), t["last_activity"], t["due_date"], t["due_quote"],
                 t["waiting_on_me"], t["impact"], json.dumps(t["facts"]), now, tid),
            )

        for entry, target, link, origin in prepared:
            if target is not None:
                touch(target["id"], entry)
                report.updated.append(target["id"])
                continue
            tid = db.allocate_task_id(conn)
            stamps = [times[s] for s in entry["sources"]]
            conn.execute(
                "INSERT INTO tasks (id, title, project, origin, category, kind, status, due_date, "
                "due_quote, requester, waiting_on_me, impact, refs_json, link, sources_json, "
                "first_seen, last_activity, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (tid, str(entry["title"]).strip(), str(entry.get("project") or "General"), origin,
                 _CATEGORY.get(entry["kind"], "action"), entry["kind"], entry.get("due"),
                 entry["due_quote"], str(entry.get("asked_by") or ""), str(entry.get("waiting") or ""),
                 entry.get("impact") or "none", json.dumps(entry["refs"]), link,
                 json.dumps(entry["sources"]), min(stamps), max(stamps), now, now),
            )
            report.added.append(f"{tid} {entry['title']}")

        for entry in good["updates"]:
            touch(entry["id"], entry)
            report.updated.append(entry["id"])
        for entry in good["resolved"]:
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
                "UPDATE tasks SET status = 'open', completed_at = NULL, closed_by = '' WHERE id = ?",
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
                "INSERT INTO notes (id, type, title, who, due, link, sources_json, first_seen) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (db.allocate_note_id(conn, prefix), kind, title, who, entry.get("due"), link,
                 json.dumps(entry["sources"]), now),
            )
            report.notes += 1

        for entry in good["fyi"]:
            prefix = "L" if entry["type"] == "learning" else "F"
            url = str(entry.get("url") or "")
            link = url if url.startswith(("https://", "http://")) else note_links[entry["sources"][0]]
            note(prefix, entry["type"], str(entry["title"]).strip(), entry, "", link)
        for entry in good["waiting_on_others"]:
            note("W", "waiting", str(entry["what"]).strip(), entry, str(entry["who"]),
                 note_links[entry["sources"][0]])

        # Content that changed after the export has not been seen by the AI.
        versions = json.loads(
            conn.execute("SELECT versions_json FROM batches WHERE id = ?", (batch_id,)).fetchone()[0]
        )
        for source in {aliases[a] for a in used}:
            if source.startswith("transcript:"):
                conn.execute(
                    "UPDATE transcripts SET status = 'bundled', exported_batch_id = ? "
                    "WHERE file_id = ? AND status = 'extracted' AND modified_time = ?",
                    (batch_id, source.split(":", 1)[1], versions[source]),
                )
            else:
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
                         "unprocessed": report.unprocessed, "skipped": errors})),
        )
    return report
