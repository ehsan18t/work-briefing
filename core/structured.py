from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from connectors.github import pr_aliases
from core import jira_identity, localtime
from core.about import About, clear_title
from core.db import CLOSED_STATUSES, WorkspaceDB, utc_now_iso
from core.groups import find_refs

RSVP_DAYS = 7
_DEADLINE_RE = re.compile(r"\b(freeze|deadline|release|cut-?off)\b", re.IGNORECASE)
_MAIL_SENDER_RE = re.compile(r"<notifications@github\.com>\s*$", re.IGNORECASE)
_REQUEST_RE = re.compile(r"@([\w-]+) requested your review on:\s*([\w.-]+/[\w.-]+)#(\d+)\s+(.+)")
_STATE_RE = re.compile(r"(Merged|Closed|Reopened) #(\d+)\b")
_PR_URL_RE = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)/pull/(\d+)")
_KEY_RE = re.compile(r"\b[A-Z][A-Z0-9]{1,9}-\d+\b")


@dataclass
class Wanted:
    source_id: str
    kind: str
    title: str
    link: str
    project: str
    token: str
    seen: str
    origin: str
    refs: list[str] = field(default_factory=list)
    due: str | None = None
    waiting: str = ""
    facts: dict[str, Any] = field(default_factory=dict)
    priority: str = ""


def _jira_priority(name: str) -> str:
    low = str(name or "").strip().lower()
    if low in ("highest", "critical", "blocker", "p0", "p1"):
        return "urgent"
    if low in ("high", "p2"):
        return "high"
    if low in ("medium", "normal", "p3"):
        return "medium"
    if low in ("low", "lowest", "trivial", "minor", "p4"):
        return "low"
    return ""


def is_deadline_event(p: dict[str, Any]) -> bool:
    if len(p.get("start") or "") < 10:
        return False
    title = p.get("title") or ""
    # Calendar adds a call link to everything, so a freeze or deadline is one by name.
    if re.search(r"\b(freeze|deadline|cut-?off)\b", title, re.IGNORECASE):
        return True
    return not p.get("has_call") and (p.get("start") == p.get("end") or bool(_DEADLINE_RE.search(title)))


def is_marker_event(p: dict[str, Any]) -> bool:
    return p.get("event_type") in ("workingLocation", "birthday", "outOfOffice", "focusTime")


_CI_STALE = "CI previously failing (checks unavailable)"


def pr_flags(p: dict[str, Any]) -> list[str]:
    return [
        text
        for key, text in (
            ("changes_requested", "changes requested"),
            ("ci_failing", _CI_STALE if p.get("ci_unavailable") else "CI failing"),
            ("conflicts", "merge conflicts"),
        )
        if p.get(key)
    ]


def _jira(
    issues: jira_identity.Issues,
    prs: list[dict[str, Any]],
    handed_off: set[str],
    handed_off_by_project: dict[tuple[str, str], set[str]] | None = None,
) -> tuple[dict[str, Wanted], dict[str, str]]:
    wanted: dict[str, Wanted] = {}
    closed: dict[str, str] = {}
    by_proj = handed_off_by_project or {}
    prs_by_issue: dict[str, list[dict[str, Any]]] = {}
    for pr in prs:
        if pr["payload"].get("mine"):
            for ref in {issues.resolve(r) for r in jira_identity.mentioned(pr["payload"]["title"])} - {""}:
                prs_by_issue.setdefault(ref, []).append(pr)
    for ref, row in issues.rows.items():
        p = row["payload"]
        source_id = row["source_key"]
        if p["status_category"] == "Done":
            closed[source_id] = f"now {p['status']}"
        elif not p.get("mine"):
            closed[source_id] = "no longer assigned to me"
        else:
            own = prs_by_issue.get(ref, [])
            open_prs = [pr["payload"] for pr in own if pr["payload"]["live_state"] in ("OPEN", "DRAFT")]
            merged = [pr for pr in own if pr["payload"]["live_state"] == "MERGED"]
            flags = sorted({f for pr in open_prs for f in pr_flags(pr)})
            if merged and not open_prs and p["status"].lower() == "code review":
                flags.append("PRs merged, ticket still in Code Review")
            proj_handed_off = by_proj.get((jira_identity.origin(p["url"]), str(p.get("project") or "").upper()), handed_off)
            wanted[source_id] = Wanted(
                source_id, "task", p["summary"], p["url"], p["project"], row["modified_token"],
                row["item_timestamp"], "jira", [ref], p.get("due"),
                facts={
                    "priority": p["priority"], "status": p["status"], "category": p["status_category"],
                    "flags": flags,
                    "handed_off": p["status"].lower() in proj_handed_off and not open_prs,
                    "prs": [{"name": f"{x['repo'].split('/')[-1]} #{x['number']}", "url": x["url"]} for x in open_prs],
                },
                priority=_jira_priority(p.get("priority", "")),
            )
    return wanted, closed


def _github(
    prs: list[dict[str, Any]], my_tickets: set[str], about: About
) -> tuple[dict[str, Wanted], dict[str, str]]:
    wanted: dict[str, Wanted] = {}
    closed: dict[str, str] = {}
    for row in prs:
        p = row["payload"]
        ref = f"{p['repo']}#{p['number']}"
        name = f"{p['repo'].split('/')[-1]} #{p['number']}"
        ticket = about.ticket(ref.lower())
        title = clear_title(p["title"], about.items[ticket]["summary"]) if ticket else p["title"]
        done = {"MERGED": "merged", "CLOSED": "closed"}.get(p["live_state"])

        review = f"review:{ref}"
        if done or p["my_review"] != "requested":
            closed[review] = done or (
                "I reviewed it" if p["my_review"] != "none" else "request removed"
            )
        else:
            re_review = bool(p.get("re_review"))
            review_facts: dict[str, Any] = {
                "pr": name, "author": p["author"], "requested_at": p.get("my_request_at") or "",
            }
            if re_review:
                review_facts["re_review"] = True
                if p.get("prior_review"):
                    review_facts["prior_review"] = p["prior_review"]
            wanted[review] = Wanted(
                review, "review", title, p["url"], p["project"], row["modified_token"],
                row["item_timestamp"], "github", [ref.lower()], waiting=p["author"],
                facts=review_facts,
                priority="high" if re_review else "medium",
            )

        own = f"github:{ref}"
        flags = pr_flags(p) if not done and p.get("mine") else []
        on_ticket = my_tickets & {about.issues.resolve(r) for r in jira_identity.mentioned(p["title"])}
        if flags and not on_ticket:
            wanted[own] = Wanted(
                own, "task", title, p["url"], p["project"], p.get("ci_action_token") or row["modified_token"],
                row["item_timestamp"], "github", [ref.lower()], facts={"pr": name, "flags": flags},
                priority="high",
            )
        else:
            closed[own] = done or ("shown on its ticket" if flags else "nothing left to fix")
    return wanted, closed


def _project(title: str, config: dict[str, Any], repo: str = "") -> str:
    projects = config.get("projects") or []
    known = {str(p.get("shorthand") or "").upper() for p in projects if p.get("shorthand")}
    # 1. Exact Jira key prefix (e.g. BCN-99)
    found = next((k.split("-")[0] for k in _KEY_RE.findall(title) if k.split("-")[0] in known), None)
    if found:
        return found
    # 2. Case-insensitive key with space or hyphen (e.g. "Bcn 99 settings page")
    for m in re.finditer(r"\b([A-Za-z][A-Za-z0-9]{1,9})[-\s]\d+\b", title):
        prefix = m.group(1).upper()
        if prefix in known:
            return prefix
    # 3. Repo name or title matching a project's full name or shorthand
    hay = f"{repo} {title}".lower()
    for p in projects:
        short = str(p.get("shorthand") or "")
        name = str(p.get("name") or "")
        if name and re.search(rf"\b{re.escape(name.lower())}\b", hay):
            return short or name
    return "General"


def _synced_repos(config: dict[str, Any]) -> set[str]:
    github = config.get("github") or {}
    repos = (github.get("repos") or []) if github.get("enabled", False) else []
    return {str(r.get("repo", "") if isinstance(r, dict) else r).strip().lower() for r in repos}


def _mail_reviews(
    mails: list[dict[str, Any]], config: dict[str, Any]
) -> tuple[dict[str, Wanted], dict[str, str]]:
    """Reviews requested in repositories that are not synced, from GitHub's notification emails."""
    synced = _synced_repos(config)
    wanted: dict[str, Wanted] = {}
    closed: dict[str, str] = {}
    aliases: dict[str, str] = {}
    for row in sorted(mails, key=lambda r: r["item_timestamp"]):
        sender, body = row["payload"].get("from") or "", (row["payload"].get("body") or "").strip()
        if not _MAIL_SENDER_RE.search(sender):
            continue
        if m := _REQUEST_RE.match(body):
            login, repo, number, title = m.groups()
            if repo.lower() in synced:
                continue
            key = f"review:{repo}#{number}"
            source_id = aliases.setdefault(key.lower(), key)
            title = title.strip().removesuffix(".")
            author = sender.split("<")[0].strip().strip('"') or login
            wanted[source_id] = Wanted(
                source_id, "review", clear_title(title, title), f"https://github.com/{repo}/pull/{number}",
                _project(title, config, repo), row["source_key"], row["item_timestamp"], "github",
                [f"{repo}#{number}".lower(), *jira_identity.mentioned(title)], waiting=author,
                facts={"pr": f"{repo.split('/')[-1]} #{number}", "author": author},
            )
            closed.pop(source_id, None)
        elif (m := _STATE_RE.match(body)) and (url := _PR_URL_RE.search(body)) and url.group(2) == m.group(2):
            if url.group(1).lower() in synced:
                continue
            key = f"review:{url.group(1)}#{url.group(2)}"
            source_id = aliases.setdefault(key.lower(), key)
            closed.pop(source_id, None)
            if m.group(1) != "Reopened":
                closed[source_id] = m.group(1).lower()
    return {k: w for k, w in wanted.items() if k not in closed}, closed


def _rsvp(events: list[dict[str, Any]], now: datetime) -> tuple[dict[str, Wanted], dict[str, str]]:
    wanted: dict[str, Wanted] = {}
    closed: dict[str, str] = {}
    horizon = now + timedelta(days=RSVP_DAYS)
    for row in sorted(events, key=lambda r: r["item_timestamp"]):
        p = row["payload"]
        source_id = f"rsvp:{row['thread_id'] or row['source_key']}"
        start = localtime.parse_iso(row["item_timestamp"])
        # Per occurrence, a dropped series would return every week.
        token = f"{p.get('title')}|{localtime.to_local(row['item_timestamp']):%H:%M}" if row["thread_id"] else p.get("start", "")
        pending = (
            p.get("my_rsvp") == "needsAction"
            and p.get("status") != "cancelled"
            and now < start <= horizon
            and not is_deadline_event(p)
            and not is_marker_event(p)
        )
        if not pending:
            closed[source_id] = "answered, cancelled or over"
        elif source_id not in wanted:
            wanted[source_id] = Wanted(
                source_id, "rsvp", p["title"], p.get("link") or "", "General", token,
                row["item_timestamp"], "calendar", due=row["item_timestamp"],
                facts={"series": bool(row["thread_id"])},
            )
    return wanted, {k: v for k, v in closed.items() if k not in wanted}


def _synced_review(w: Wanted) -> bool:
    """A review tracked from a synced repository's API, rather than from notification email."""
    return w.kind == "review" and "requested_at" in w.facts


def _after(a: str, b: str) -> bool:
    try:
        return localtime.parse_iso(a.replace("Z", "+00:00")) > localtime.parse_iso(b.replace("Z", "+00:00"))
    except ValueError:
        return False


def sync_structured(
    db: WorkspaceDB, config: dict[str, Any], fresh: set[str], now: datetime | None = None
) -> list[str]:
    """`fresh`: sources read completely in this run. Others neither open nor close anything."""
    now = now or datetime.now(timezone.utc)
    prs = db.get_raw_items("github")
    raw_aliases = pr_aliases(r["source_key"] for r in prs)
    ambiguous = {key.removeprefix("github:") for key, alias in raw_aliases.items() if alias is None}
    prs = [r for r in prs if r["source_key"].removeprefix("github:").lower() not in ambiguous]
    # A partial sync can write a raw row without reconciling tasks. If the next
    # read is unknown, also honor the last failure the user actually saw.
    unknown = {r["source_key"].lower(): r["payload"] for r in prs
               if r["payload"].get("ci_unavailable") and not r["payload"].get("ci_failing")}
    if unknown:
        for task in db.get_tasks("source_id LIKE 'github:%' AND status NOT IN ('completed', 'cancelled')"):
            sid = task["source_id"].lower()
            if sid in unknown and {"CI failing", _CI_STALE}.intersection(task["facts"].get("flags") or []):
                unknown[sid]["ci_failing"] = True

    wanted: dict[str, Wanted] = {}
    closed: dict[str, str] = {}
    statuses = config.get("jira", {}).get("handed_off_statuses", ["QA"])
    handed_off = {str(s).lower() for s in statuses}
    handed_off_by_project: dict[tuple[str, str], set[str]] = {}
    for target in (config.get("jira") or {}).get("targets") or []:
        proj = str(target.get("project") or "").upper()
        if proj and target.get("handed_off_statuses"):
            handed_off_by_project[jira_identity.origin(target.get("base_url") or ""), proj] = {str(s).lower() for s in target["handed_off_statuses"]}
    about = About(db, config)
    jira_w, jira_c = _jira(about.issues, prs, handed_off, handed_off_by_project)
    # Without a fresh Jira read the ticket's line cannot show the PR's problems.
    tickets = {w.refs[0] for w in jira_w.values()} if "jira" in fresh else set()
    mail_w, mail_c = _mail_reviews(db.get_raw_items("gmail"), config)
    # A fresh read of a different repo cannot override mail with a retired repo's cached PR.
    if "github" in config:
        synced = _synced_repos(config)
        prs = [r for r in prs if r["payload"]["repo"].lower() in synced]
    for name, (w, c) in (
        ("gmail", (mail_w, mail_c)),
        ("jira", (jira_w, jira_c)),
        ("github", _github(prs, tickets, about)),
        ("calendar", _rsvp(db.get_raw_items("calendar"), now)),
    ):
        if name in fresh:
            wanted |= w
            closed |= c

    stamp = utc_now_iso()
    log: list[str] = []
    backup = db.create_backup(tag="pre-sync")
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        rows = {t["source_id"]: t for t in db.get_tasks("source_id IS NOT NULL")}
        aliases = pr_aliases(key for key in rows if key.startswith(("review:", "github:")))
        for ref in ambiguous:
            aliases[f"review:{ref}"] = aliases[f"github:{ref}"] = None
        for key, alias in aliases.items():
            if alias is None:
                print(f"       [github] Skipping ambiguous aliases for {key}; manual repair required.")
        if "jira" in fresh:
            _legacy_tasks(conn, about.issues, rows, log)
        for sid, w in wanted.items():
            sid = aliases.get(sid.lower(), sid)
            if sid is None:
                continue
            facts = {**w.facts, "token": w.token}
            row = rows.get(sid)
            if row is None:
                tid = db.allocate_task_id(conn)
                conn.execute(
                    "INSERT INTO tasks (id, source_id, kind, title, link, project, origin, status, priority, "
                    "due_date, waiting_on_me, refs_json, facts_json, first_seen, last_activity, "
                    "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (tid, sid, w.kind, w.title, w.link, w.project, w.origin, w.priority, w.due, w.waiting,
                     json.dumps(w.refs), json.dumps(facts), stamp, w.seen, stamp, stamp),
                )
                log.append(f"{tid} opened: {w.title}")
                continue
            reopen = row["status"] in CLOSED_STATUSES and (
                # What I closed myself returns only when the source has changed since.
                row["closed_by"] != "me" or row["closed_token"] != w.token
            )
            if reopen and row["closed_by"] == "me" and _synced_review(w):
                # A review I closed returns only for a request made after I closed it. Without
                # that evidence (a rename, a new co-reviewer, a failed timeline read) it stays closed.
                asked = str(w.facts.get("requested_at") or "")
                reopen = bool(asked and row["completed_at"] and _after(asked, row["completed_at"]))
            status = "open" if reopen else row["status"]
            known = {} if reopen else {k: True for k in ("my_due", "ai_due", "ai_waiting", "user_project") if row["facts"].get(k)}
            facts |= known
            due = row["due_date"] if known.get("my_due") or known.get("ai_due") else w.due
            waiting = row["waiting_on_me"] if known.get("ai_waiting") else w.waiting
            priority = row["priority"] if row.get("user_priority") else (w.priority or row["priority"])
            project = row["project"] if known.get("user_project") else w.project
            seen = max(row["last_activity"], w.seen)
            if w.origin == "jira" and row["last_activity"]:
                # A subsecond UTC event may sort before its whole-second form as text.
                seen = w.seen if _after(w.seen, row["last_activity"]) else row["last_activity"]
            new_title = row["title"] if row["user_title"] else w.title
            changed = reopen or (
                new_title, w.link, project, priority, due, waiting, w.refs, facts, seen, status,
            ) != (
                row["title"], row["link"], row["project"], row["priority"], row["due_date"],
                row["waiting_on_me"], row["refs"], row["facts"], row["last_activity"], row["status"],
            )
            if changed:
                conn.execute(
                    "UPDATE tasks SET title = ?, link = ?, project = ?, priority = ?, due_date = ?, waiting_on_me = ?, "
                    "refs_json = ?, facts_json = ?, last_activity = ?, status = ?, updated_at = ? WHERE id = ?",
                    (new_title, w.link, project, priority, due, waiting,
                     json.dumps(w.refs), json.dumps(facts), seen, status, stamp, row["id"]),
                )
            if reopen:
                conn.execute(
                    "UPDATE tasks SET completed_at = NULL, closed_by = '', outcome = '' WHERE id = ?",
                    (row["id"],),
                )
                log.append(f"{row['id']} reopened: {w.title}")
        for sid, reason in closed.items():
            sid = aliases.get(sid.lower(), sid)
            if sid is None:
                continue
            row = rows.get(sid)
            if row and row["status"] not in CLOSED_STATUSES:
                conn.execute(
                    "UPDATE tasks SET status = 'completed', completed_at = ?, closed_by = 'source', "
                    "outcome = ?, updated_at = ? WHERE id = ?", (stamp, reason, stamp, row["id"]),
                )
                log.append(f"{row['id']} closed ({reason}): {row['title']}")
        finished = {s.removeprefix("review:").lower() for s in mail_c} if "gmail" in fresh else set()
        _close_asks(conn, db, log, stamp, fresh, finished - ambiguous, about.issues, prs)
        if log:
            db.log_undo_point(conn, "sync", backup, {"changes": len(log)})
    if not log:
        backup.unlink(missing_ok=True)
    return log


def _jira_semantic(p: dict[str, Any]) -> dict[str, Any]:
    # Same fields as the connector fingerprint, modulo the browse URL spelling.
    return {**{k: v for k, v in p.items() if k not in ("url", "updated")}, "url": jira_identity.browse_ref(p["url"])}


def _legacy_tasks(conn: Any, issues: jira_identity.Issues, tasks: dict[str, dict[str, Any]], log: list[str]) -> None:
    """Reuse a T-ID on positive, matching evidence only. Preserve unbound history in place."""
    for key, old in issues.legacy.items():
        old_sid = old["source_key"]
        if not (task := tasks.get(old_sid)):
            continue
        link = jira_identity.browse_ref(task["link"])
        ref = issues.resolve(key)
        if not link or not ref or jira_identity.browse_ref(old["payload"].get("url") or "") != link:
            # A legacy raw row must not update a task whose own origin disagrees.
            continue
        if ref == key:  # Readable pre-namespace snapshot; no new observation yet.
            continue
        new = issues.rows[ref]
        sid = new["source_key"]
        if sid in tasks or ref != link:
            continue
        token = task["closed_token"]
        if (task["closed_by"] == "me" and token == old["modified_token"]
                and _jira_semantic(old["payload"]) == _jira_semantic(new["payload"])):
            token = new["modified_token"]  # Canonical URL spelling alone is not a source change.
        conn.execute("UPDATE tasks SET source_id=?, refs_json=?, closed_token=? WHERE id=?",
                     (sid, json.dumps([ref]), token, task["id"]))
        task.update(source_id=sid, refs=[ref], closed_token=token)
        tasks[sid] = tasks.pop(old_sid)
        log.append(f"{task['id']} bound to Jira issue {ref}")


def _close_asks(conn: Any, db: WorkspaceDB, log: list[str], stamp: str, fresh: set[str], finished: set[str],
                issues: jira_identity.Issues, raw_prs: list[dict[str, Any]]) -> None:
    """Reviews and QA asked for in messages, once every PR or issue they name is finished."""
    prs = {
        f"{r['payload']['repo']}#{r['payload']['number']}".lower(): r["payload"]
        for r in raw_prs
    } if "github" in fresh else {}
    for t in db.get_tasks("source_id IS NULL AND COALESCE(scope, 'work') != 'personal' AND status NOT IN ('completed', 'cancelled')"):
        refs = set(t["refs"]) or find_refs(t["title"])
        if t["kind"] == "review":
            refs = {r.lower() for r in refs if "#" in r}
            done = [
                r in finished or r in prs and (prs[r]["live_state"] in ("MERGED", "CLOSED") or prs[r]["my_review"] == "APPROVED")
                for r in refs
            ]
        elif t["kind"] == "qa":
            refs = {r for r in refs if "#" not in r}
            if refs:
                # Older extracted tasks stored the bare key even when their own
                # source explicitly linked a different site. Never discard that origin.
                refs = jira_identity.bind(refs, [t["title"]])
                texts = []
                for source in t["sources"]:
                    p = db.get_raw_item_payload(source) or {}
                    texts.extend(str(p.get(k) or "") for k in ("text", "body", "subject"))
                refs = jira_identity.bind(refs, texts)
                if (refs & jira_identity.unsupported_keys([t["title"], *texts])
                        or issues.unbound_meeting_refs(db, t["sources"], refs)):
                    continue
            done = ["jira" in fresh and (row := issues.row(r)) is not None and row["payload"]["status_category"] == "Done" for r in refs]
        else:
            continue
        # A ticked-then-reopened ask carries this marker and is mine to close.
        if not done or not all(done) or "[auto-closed]" in t["notes"]:
            continue
        if t["kind"] == "review" and re.search(r"(?<![\w/])#\d+|\bPR\s*\d+", re.sub(r"[\w.-]+/[\w.-]+#\d+", "", t["title"])):
            numbers = {r.rsplit("#", 1)[1] for r in refs}
            if set(re.findall(r"(?:#|\bPR\s*)(\d+)", t["title"])) - numbers:
                continue
        reason = f"{', '.join(sorted(refs))} finished"
        conn.execute(
            "UPDATE tasks SET status = 'completed', completed_at = ?, closed_by = 'source', outcome = ?, "
            "notes = trim(notes || char(10) || ?), updated_at = ? WHERE id = ?",
            (stamp, reason, f"[{localtime.today()}] [auto-closed] {reason}", stamp, t["id"]),
        )
        log.append(f"{t['id']} closed ({reason}): {t['title']}")
