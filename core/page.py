from __future__ import annotations

import hashlib
import json
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from core import jira_identity, localtime
from core.about import About
from core.db import CLOSED_STATUSES, WorkspaceDB, utc_now_iso
from core.extract import source_link
from core.ranking import Ranked, days_between, due_day, rank_all, settings
from core.structured import is_deadline_event, is_marker_event

WAITING_SHOWN = 4
TITLED_TICKETS, TICKET_TITLE_CHARS = 2, 80
LABELS = {"reply": "REPLY", "review": "REVIEW", "rsvp": "RSVP", "qa": "QA", "task": "TASK"}
_LINE_RE = re.compile(r"^\s*- \[([ xX])\] (.*) · ([TFLWI]-\d+)\s*$")
_BODY_RE = re.compile(
    r"^(?:(?:⇈ Highest|↑ High) · )?(?:\[[^\]]*\]\([^)]*\) · )?\*\*((?:\\.|[^\\])+?)\*\*(?: · (.*))?$"
)
_TIME_RE = re.compile(r"\s+(\d{1,2})(?::(\d{2}))?\s*([AP]M)$", re.IGNORECASE)
MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def esc(text: str) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    return re.sub(r"([\\`*_\[\]<>|])", r"\\\1", text)


def unesc(text: str) -> str:
    return re.sub(r"\\([\\`*_\[\]<>|])", r"\1", text).strip()


def link(text: str, url: str) -> str:
    return f"[{esc(text)}]({url.replace(' ', '%20').replace(')', '%29')})" if url else esc(text)


def clock(dt: datetime) -> str:
    return f"{dt.hour % 12 or 12}:{dt.minute:02d} {'AM' if dt.hour < 12 else 'PM'}"


def short_day(day: str, weekday: bool = True) -> str:
    d = date.fromisoformat(day)
    return (d.strftime("%a ") if weekday else "") + f"{d.day} {MONTHS[d.month - 1]}"


def _due_text(r: Ranked, today: str) -> str:
    due = r.task["due_date"]
    if not due:
        return ""
    if r.tier == "stale":
        return f"due {short_day(due_day(due), weekday=False)}"
    if r.overdue:
        return f"**overdue {r.overdue}d**"
    time = ""
    if len(due) > 10:
        has_offset = bool(re.search(r"(?:[zZ]|[+-]\d{2}:?\d{2})$", due))
        local = localtime.to_local(due) if has_offset else datetime.fromisoformat(due)
        time = " " + clock(local)
    left = days_between(today, due_day(due))
    verb = "" if r.task["kind"] == "rsvp" else "due "
    if left <= 1:
        return f"**{verb}{'today' if left == 0 else 'tomorrow'}{time}**"
    return f"{verb}{short_day(due_day(due))}{time}"


def parse_body(body: str) -> dict[str, Any] | None:
    m = _BODY_RE.match(body)
    if not m:
        return None
    return {"title": m.group(1), "rest": [p.strip().strip("*").strip() for p in (m.group(2) or "").split(" · ") if p.strip()]}


class _Page:
    def __init__(self) -> None:
        self.out: list[str] = []
        self.lines: dict[str, dict[str, Any]] = {}

    def add(self, *text: str) -> None:
        self.out.extend(text)

    def item(self, item_id: str, body: str, detail: str = "", indent: str = "") -> None:
        self.lines[item_id] = parse_body(body) or {"title": "", "rest": []}
        self.add(f"{indent}- [ ] {body} · {item_id}")
        if detail:
            self.add(f"{indent}  {detail}")


def _where(t: dict[str, Any], db: WorkspaceDB) -> str:
    if t["kind"] == "rsvp":
        return link("Open invite", t["link"]) if t["link"] else ""
    if t["facts"].get("pr"):
        return link(t["facts"]["pr"], t["link"])
    url = t["link"] or next((u for s in t["sources"] if (u := source_link(db, s))), "")
    if t["source_id"] or not url:
        return ""
    names = {
        "meeting": "Meeting notes", "email": "Email", "chat_dm": "Direct message",
        "chat_group": "Group chat",
    }
    name = names.get(t["origin"])
    if name is None and t["sources"]:
        with db.connect() as conn:
            row = conn.execute(
                "SELECT container FROM raw_items WHERE source_key = ?", (t["sources"][0],)
            ).fetchone()
        name = (row["container"] or "").removesuffix(" (SPACE)") if row else None
    return link(name or "Source", url)


def _ref_links(t: dict[str, Any], urls: dict[str, str], about: About) -> list[str]:
    if (t["source_id"] or "").startswith("jira:"):
        return [link(p["name"], p["url"]) for p in t["facts"].get("prs", [])]
    prs = [r for r in t["refs"] if "#" in r]
    keys = [r for r in t["refs"] if "#" not in r] + [k for r in prs if (k := about.ticket(r))]
    keys = list(dict.fromkeys(keys))
    out = []
    for key in keys:
        name = about.items.get(key, {}).get("summary", "")
        # A task about many tickets lists only their keys.
        if len(keys) > TITLED_TICKETS or name.lower() == t["title"].lower():
            name = ""
        if len(name) > TICKET_TITLE_CHARS:
            name = name[:TICKET_TITLE_CHARS].rsplit(None, 1)[0] + "..."
        out.append(f"{link(key.rsplit('/', 1)[-1], urls.get(key) or jira_identity.browse_ref(key))} {esc(name)}".strip())
    if t["source_id"]:
        return out
    for ref in prs:
        name = ref.split("/")[-1].replace("#", " #")
        pr_url = "https://github.com/" + ref.replace("#", "/pull/")
        out.append(link(name, urls.get(ref) or pr_url))
    return out


def _task_line(page: _Page, db: WorkspaceDB, r: Ranked, today: str, urls: dict[str, str], about: About, indent: str = "") -> None:
    t, facts = r.task, r.task["facts"]
    source_id = t["source_id"] or ""
    key = source_id.removeprefix("jira:").rsplit("/", 1)[-1] if source_id.startswith("jira:") else ""
    priority = {"Highest": "⇈ Highest", "High": "↑ High"}.get(facts.get("priority", ""), "")
    parts = [priority, link(key, t["link"]) if key else "", f"**{esc(t['title'])}**"]
    parts += [LABELS[t["kind"]] if not key else "", _due_text(r, today)]
    who = t["requester"] if t["requester"] and t["requester"] not in r.reason else ""
    age = days_between(localtime.local_day(t["first_seen"] or t["created_at"]), today)
    flags = [f"**{f}**" for f in facts.get("flags", [])]
    where, refs = _where(t, db), _ref_links(t, urls, about)
    detail = [
        *([*refs, where] if t["source_id"] else [where, *refs]), esc(facts.get("status", "")), esc(r.reason), esc(who),
        *flags, f"{age}d" if age >= 2 else "",
    ]
    page.item(t["id"], " · ".join(p for p in parts if p), " · ".join(p for p in detail if p), indent)


def _tier(page: _Page, db: WorkspaceDB, rows: list[Ranked], cap: int | None, cfg: dict[str, int], today: str, urls: dict[str, str], about: About) -> None:
    shown, rest = (rows[:cap], rows[cap:]) if cap else (rows, [])

    def emit(items: list[Ranked]) -> None:
        by_author: dict[str, list[Ranked]] = {}
        for r in items:
            if r.task["kind"] == "review" and r.task["facts"].get("author"):
                by_author.setdefault(r.task["facts"]["author"], []).append(r)
        done: set[str] = set()
        for r in items:
            if r.task["id"] in done:
                continue
            bundle = by_author.get(r.task["facts"].get("author", ""), [])
            if r.task["kind"] == "review" and len(bundle) >= cfg["group_reviews_from"]:
                page.add(f"- **{len(bundle)} reviews for {esc(r.task['facts']['author'])}**")
                for b in bundle:
                    _task_line(page, db, b, today, urls, about, "  ")
                    done.add(b.task["id"])
            else:
                _task_line(page, db, r, today, urls, about)

    emit(shown)
    if rest:
        page.add("", f"<details><summary>{len(rest)} more</summary>", "")
        emit(rest)
        page.add("", "</details>")
    page.add("")


def _schedule(db: WorkspaceDB, today: str) -> list[str]:
    events: dict[str, list[tuple[str, str, str]]] = {}
    for row in db.get_raw_items("calendar"):
        p = row["payload"]
        start, end = p.get("start") or "", p.get("end") or ""
        if p.get("status") == "cancelled" or not start or is_marker_event(p) or p.get("my_rsvp") == "declined":
            continue
        note = "deadline" if is_deadline_event(p) else "no reply yet" if p.get("my_rsvp") == "needsAction" else ""
        if len(start) == 10:
            first, last = start, (date.fromisoformat(end or start) - timedelta(days=1 if end else 0)).isoformat()
            time, order = "All day", ""
        else:
            s, e = localtime.to_local(start), localtime.to_local(end or start)
            first = last = s.strftime("%Y-%m-%d")
            time, order = clock(s) + ("" if s == e else f"-{clock(e)}"), s.strftime("%H:%M")
        day = max(first, today)
        if day <= max(last, first):
            events.setdefault(day, []).append((order, time, f"{link(p['title'], p.get('link') or '')} | {note}"))
    tomorrow = (date.fromisoformat(today) + timedelta(days=1)).isoformat()
    later = min((d for d in events if d > tomorrow), default=None)
    rows = ["| Day | Time | Event | |", "| :--- | :--- | :--- | :--- |"]
    for day, name in ((today, "**Today**"), (tomorrow, "**Tomorrow**"), (later, "")):
        if day is None:
            continue
        label = name or f"**{short_day(day)}**"
        listed = sorted(set(events.get(day, [])))
        if not listed:
            rows.append(f"| {label} | | No events | |")
        for n, (_, time, event) in enumerate(listed):
            rows.append(f"| {label if n == 0 else ''} | {time} | {event} |")
    return rows


def source_problems(db: WorkspaceDB) -> list[str]:
    out = []
    for name in ("gmail", "calendar", "chat", "drive", "github", "jira"):
        error = db.get_sync_value(f"source_error:{name}")
        if error:
            last = db.get_sync_value(f"source_ok:{name}")
            when = ""
            if last:
                local = localtime.to_local(last)
                when = f" · last complete read {short_day(local.strftime('%Y-%m-%d'))}, {clock(local)}"
            out.append(f"**{name.capitalize()} couldn't be read** · {esc(error)[:160]}{when}")
    return out


def build(db: WorkspaceDB, config: dict[str, Any]) -> tuple[str, dict[str, dict[str, Any]]]:
    cfg, today = settings(config), localtime.today()
    page, about = _Page(), About(db, config)
    ranked = rank_all(db.get_active_tasks(), config)
    urls = {ref: p["url"] for ref, p in about.items.items()}
    everything = [r for rows in ranked.values() for r in rows]
    active = [r for r in everything if r.tier != "stale"]
    late = sum(r.overdue > 0 for r in active)
    soon = sum(
        bool(r.task["due_date"]) and r.task["kind"] != "rsvp" and 0 <= days_between(today, due_day(r.task["due_date"])) <= 1
        for r in active
    )
    last = db.get_sync_value("last_page_at")
    since = last if last and localtime.local_day(last) != today else db.get_sync_value("previous_page_at")
    closed = db.get_tasks(
        "status IN ('completed', 'cancelled') AND completed_at >= ?",
        (since or localtime.day_start_utc(today),),
    )
    closed.sort(key=lambda t: t["completed_at"] or "", reverse=True)

    head = [f"**{short_day(today)}**", clock(localtime.to_local(utc_now_iso())), f"{len(everything)} open"]
    head += [f"**{late} overdue**"] if late else []
    head += [f"**{soon} due by tomorrow**"] if soon else []
    head += [f"{len(closed)} closed since last briefing"] if closed else []
    page.add(" · ".join(head), "", "Tick = done · delete the line = drop · edit the title or date to change it", "")
    for problem in source_problems(db):
        page.add(f"> {problem}", "")

    caps = {"now": cfg["now_max"], "today": cfg["today_max"], "week": None}
    for tier, name in (("now", "Now"), ("today", "Today")):
        if ranked[tier]:
            page.add(f"## {name}", "")
            _tier(page, db, ranked[tier], caps[tier], cfg, today, urls, about)
        elif tier == "now":
            page.add("## Now", "", "Nothing urgent.", "")
    page.add("## Schedule", "", *_schedule(db, today), "")
    if ranked["week"]:
        page.add("## This week", "")
        _tier(page, db, ranked["week"], None, cfg, today, urls, about)
    if ranked["stale"]:
        page.add("## Still relevant?", "", "Tick if done, delete to drop, or write a new date.", "")
        for r in ranked["stale"]:
            parts = [f"**{esc(r.task['title'])}**", _due_text(r, today) or "due none", esc(r.reason)]
            where = [_where(r.task, db), *_ref_links(r.task, urls, about), esc(r.task["requester"] or "")]
            page.item(r.task["id"], " · ".join(parts), " · ".join(p for p in where if p))
        page.add("")

    with db.connect() as conn:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=cfg["fyi_days"])).isoformat()
        notes = [dict(n) for n in conn.execute(
            "SELECT * FROM notes WHERE closed_at IS NULL AND (type = 'waiting' OR first_seen >= ?) "
            "ORDER BY first_seen DESC, id", (cutoff,)
        ).fetchall()]
    by_type = {k: [n for n in notes if n["type"] == k] for k in ("waiting", "announcement", "info", "learning")}

    def note_line(n: dict[str, Any]) -> None:
        bits = [f"**{esc(n['title'])}**", esc(n["who"])]
        if n["due"]:
            bits.append(f"promised {short_day(due_day(n['due']))}")
        bits.append(link("source" if n["type"] != "learning" else "open", n["link"]) if n["link"] else "")
        page.item(n["id"], " · ".join(b for b in bits if b))

    if by_type["waiting"]:
        page.add("## Waiting on others", "")
        first, rest = by_type["waiting"][:WAITING_SHOWN], by_type["waiting"][WAITING_SHOWN:]
        for n in first:
            note_line(n)
        if rest:
            page.add("", f"<details><summary>{len(rest)} more</summary>", "")
            for n in rest:
                note_line(n)
            page.add("", "</details>")
        page.add("")

    def fold(name: str, count: int) -> None:
        page.add(f"<details><summary><b>{name}</b> · {count}</summary>", "")

    if ranked["handed_off"]:
        fold("Handed off, in QA", len(ranked["handed_off"]))
        _tier(page, db, ranked["handed_off"], None, cfg, today, urls, about)
        page.add("</details>", "")
    if ranked["later"]:
        fold("Later", len(ranked["later"]))
        _tier(page, db, ranked["later"], None, cfg, today, urls, about)
        page.add("</details>", "")
    for kind, name in (("announcement", "Worth knowing"), ("info", "Info"), ("learning", "Learning")):
        if by_type[kind]:
            fold(name, len(by_type[kind]))
            for n in by_type[kind]:
                note_line(n)
            page.add("", "</details>", "")
    if closed:
        fold("Closed", len(closed))
        for t in closed[:15]:
            by = {"me": "by me", "source": t["outcome"] or "by its source"}.get(t["closed_by"], t["outcome"])
            verb = "dropped" if t["status"] == "cancelled" else "done"
            page.add(f"- {link(t['title'], t['link'])} · {verb} {esc(by or '')} · {t['id']}")
        if len(closed) > 15:
            page.add(f"- and {len(closed) - 15} more")
        page.add("", "</details>", "")
    pending = db.get_status_summary()["unprocessed_raw"]
    if pending:
        page.add("<details><summary><b>Run notes</b></summary>", "")
        page.add("- Not processed yet: " + ", ".join(f"{v} {k}" for k, v in sorted(pending.items())))
        page.add("", "</details>", "")
    return "\n".join(page.out).rstrip() + "\n", page.lines


def _hash(text: str) -> str:
    return hashlib.sha256(text.replace("\r\n", "\n").encode("utf-8")).hexdigest()


def render(db: WorkspaceDB, config: dict[str, Any]) -> Path:
    out = Path(config["storage"].get("briefings_dir", "briefings"))
    out.mkdir(parents=True, exist_ok=True)
    text, lines = build(db, config)
    dated = out / f"{localtime.today()}.md"
    now = utc_now_iso()
    last = db.get_sync_value("last_page_at")
    if last and localtime.local_day(last) != localtime.today():
        db.set_sync_value("previous_page_at", last)
    db.set_sync_value("last_page_at", now)
    for path in (dated, out / "LATEST.md"):
        path.write_text(text, encoding="utf-8", newline="\n")
        # Recorded per file: a write that fails later must not make this one look edited.
        with db.connect() as conn:
            conn.execute(
                "INSERT INTO pages(path, content_hash, lines_json, rendered_at) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(path) DO UPDATE SET content_hash = excluded.content_hash, "
                "lines_json = excluded.lines_json, rendered_at = excluded.rendered_at",
                (path.as_posix(), _hash(text), json.dumps(lines), now),
            )
    return out / "LATEST.md"


def parse_date(text: str, today: str) -> str | None:
    text = re.sub(r"^(?:over)?due\s+", "", text.strip(), flags=re.IGNORECASE)
    time = ""
    m = _TIME_RE.search(text)
    if m:
        hour, minute = int(m.group(1)), int(m.group(2) or 0)
        if not 1 <= hour <= 12 or minute > 59:
            return None
        hour = hour % 12 + (12 if m.group(3).upper() == "PM" else 0)
        time, text = f"T{hour:02d}:{minute:02d}", text[: m.start()]
    text = text.strip()
    if text.lower() in ("today", "tomorrow"):
        ahead = 0 if text.lower() == "today" else 1
        return (date.fromisoformat(today) + timedelta(days=ahead)).isoformat() + time
    text = re.sub(r"^(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+", "", text, flags=re.IGNORECASE)
    year = int(today[:4])
    for fmt in ("%Y-%m-%d", "%d %b %Y", "%d %B %Y", "%b %d %Y", "%B %d %Y"):
        try:
            return datetime.strptime(text, fmt).strftime("%Y-%m-%d") + time
        except ValueError:
            pass
    # A written date without a year is about what comes next.
    for y in (year, year + 1):
        for fmt in ("%d %b %Y", "%d %B %Y", "%b %d %Y", "%B %d %Y"):
            try:
                day = datetime.strptime(f"{text} {y}", fmt).strftime("%Y-%m-%d")
            except ValueError:
                continue
            if day >= today:
                return day + time
    return None


def _page_items(text: str, lines: dict[str, Any]) -> dict[str, tuple[bool, dict[str, Any] | None]]:
    found: dict[str, tuple[bool, dict[str, Any] | None]] = {}
    for raw in text.splitlines():
        m = _LINE_RE.match(raw)
        if m and m.group(3) in lines and m.group(3) not in found:
            found[m.group(3)] = (m.group(1) in "xX", parse_body(m.group(2)))
    return found


def read_feedback(
    text: str, lines: dict[str, dict[str, Any]], today: str
) -> tuple[list[tuple[str, str, str]], list[str]]:
    """Changes as (action, id, value), plus warnings."""
    changes: list[tuple[str, str, str]] = []
    warnings: list[str] = []
    # An ID anywhere keeps its line from counting as deleted, even when the line is malformed.
    mentioned = set(re.findall(r"\b[TFLWI]-\d{3,}\b", text))
    present = _page_items(text, lines)
    for item_id, (ticked, body) in present.items():
        shown = lines[item_id]
        if body is None:
            warnings.append(f"{item_id}: title or date not read, keep the title in **bold**.")
        else:
            if body["title"] != shown["title"] and unesc(body["title"]):
                changes.append(("title", item_id, unesc(body["title"])))
            added = [p for p in body["rest"] if p not in shown["rest"]]
            days = [d for p in added if (d := parse_date(p, today))]
            if days:
                changes.append(("due", item_id, days[0]))
            elif added:
                warnings.append(f"{item_id}: '{' · '.join(added)}' is not a date, kept as it was.")
        if ticked:
            changes.append(("done", item_id, ""))
    for item_id in sorted(set(lines) & mentioned - set(present)):
        warnings.append(f"{item_id}: its line was not recognised, so nothing changed.")
    gone = set(lines) - mentioned
    if gone and (not present or len(gone) * 2 > len(lines)):
        warnings.append(f"{len(gone)} of {len(lines)} lines are missing, so none were dropped.")
    else:
        changes += [("drop", i, "") for i in sorted(gone)]
    return changes, warnings


def _after_feedback(text: str, lines: dict[str, Any], changes: list[tuple[str, str, str]]) -> dict[str, Any]:
    """What the page shows once its edits are applied, so they are never applied twice."""
    closed = {i for action, i, _ in changes if action in ("done", "drop")}
    items = _page_items(text, lines)
    return {
        i: (items[i][1] if i in items and items[i][1] else shown)
        for i, shown in lines.items()
        if i not in closed
    }


def apply_feedback(db: WorkspaceDB) -> list[str]:
    today = localtime.today()
    changes: list[tuple[str, str, str]] = []
    log: list[str] = []
    seen: list[tuple[str, str, str]] = []
    with db.connect() as conn:
        pages = [dict(p) for p in conn.execute("SELECT * FROM pages ORDER BY rendered_at DESC").fetchall()]
    newest = pages[0]["rendered_at"] if pages else ""
    # The file saved last wins when both were edited.
    pages.sort(key=lambda p: Path(p["path"]).stat().st_mtime_ns if Path(p["path"]).exists() else 0)
    for p in pages:
        path = Path(p["path"])
        if p["rendered_at"] != newest or not path.exists():
            continue
        text = path.read_text(encoding="utf-8-sig")
        if _hash(text) == p["content_hash"]:
            continue
        lines = json.loads(p["lines_json"])
        found, warnings = read_feedback(text, lines, today)
        # A guarded close only succeeds once. Supersede older closure decisions
        # before writing, without reversing the order of title and date edits.
        closing = {i for action, i, _ in found if action in ("done", "drop") and i.startswith("T-")}
        if closing:
            changes = [c for c in changes if c[1] not in closing or c[0] not in ("done", "drop")]
        changes += [c for c in found if c not in changes]
        log += warnings
        seen.append((_hash(text), json.dumps(_after_feedback(text, lines, found)), p["path"]))
    if not seen:
        return log

    rows = {t["id"]: t for t in db.get_tasks()}
    backup = db.create_backup(tag="pre-feedback") if changes else None
    now = utc_now_iso()
    applied = 0
    with db.connect() as conn:
        for action, item_id, value in changes:
            if not item_id.startswith("T-"):
                if action in ("done", "drop"):
                    if conn.execute("UPDATE notes SET closed_at = ? WHERE id = ?", (now, item_id)).rowcount:
                        applied += 1
                        log.append(f"{item_id} closed")
                else:
                    log.append(f"{item_id}: notes can only be ticked or deleted, edit ignored.")
                continue
            t = rows.get(item_id)
            if not t or t["status"] in CLOSED_STATUSES:
                continue
            if action in ("done", "drop"):
                status = "completed" if action == "done" else "cancelled"
                updated = conn.execute(
                    "UPDATE tasks SET status = ?, completed_at = ?, closed_by = 'me', closed_token = ?, "
                    "updated_at = ? WHERE id = ? AND status NOT IN ('completed', 'cancelled')",
                    (status, now, t["facts"].get("token", ""), now, item_id),
                )
                # A later page can still contain edits for this just-closed task.
                t["status"] = status
            elif action == "title":
                # Ticket and PR titles are live and come from their source.
                if t["source_id"]:
                    log.append(f"{item_id}: its title comes from the source, edit ignored.")
                    continue
                updated = conn.execute(
                    "UPDATE tasks SET title = ?, user_title = 1, updated_at = ? "
                    "WHERE id = ? AND status NOT IN ('completed', 'cancelled')",
                    (value, now, item_id),
                )
            elif t["kind"] == "rsvp":
                log.append(f"{item_id}: an invite's date comes from the calendar, edit ignored.")
                continue
            else:
                facts = {**t["facts"], "my_due": True}
                updated = conn.execute(
                    "UPDATE tasks SET due_date = ?, due_quote = '', last_activity = ?, facts_json = ?, updated_at = ? "
                    "WHERE id = ? AND status NOT IN ('completed', 'cancelled')",
                    (value, now, json.dumps(facts), now, item_id),
                )
            if not updated.rowcount:
                continue
            applied += 1
            log.append(f"{item_id} {action} {value}".strip() + f": {t['title']}")
        conn.executemany("UPDATE pages SET content_hash = ?, lines_json = ? WHERE path = ?", seen)
        if backup and applied:
            db.log_undo_point(conn, "feedback", backup, {"changes": applied})
    return log
