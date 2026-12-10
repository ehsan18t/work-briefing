from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from core import localtime
from core.about import About
from core.db import WorkspaceDB, utc_now_iso
from core.extract import Names, calendar_lines, parse_reply, unanswered
from core.groups import find_refs
from core.prompts import REVIEW_RULES

VERDICTS = ("keep", "done", "maybe_done", "past_event", "duplicate", "not_mine")
# A model's opinion never closes work: these only ask me on the page.
DOUBTS = {"maybe_done": "looks done", "past_event": "may be over", "not_mine": "may not be yours"}
IMPACTS = ("none", "blocks", "release", "production")
SAME_PLACE, ELSEWHERE = 12, 8
# Small models judge long lists carelessly, so the list grows with the model's chunk size.
TOKENS_PER_ITEM = 3000
ABOUT_CHARS = 400
_STOP = set("this that with from have will please about review send share create update make before after your".split())


def _words(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9]{4,}", text.lower()) if w not in _STOP}


def _live(ref: str, items: dict[str, dict[str, Any]]) -> dict[str, str] | None:
    p = items.get(ref.lower())
    if p is None:
        return None
    if "key" in p:
        return {"ref": ref, "state": p["status"], "assigned_to": p["assignee"]}
    return {"ref": ref, "state": p["live_state"], "my_review": p["my_review"], "author": p["author"]}


def build(db: WorkspaceDB, config: dict[str, Any], count: Any, limit: int) -> list[tuple[str, dict[str, Any]]]:
    """Prompts with the aliases each one uses. Empty when there is nothing to review."""
    names = Names(db, config)
    about = About(db)
    chats = db.get_raw_items("chat", "gmail")
    by_key = {r["source_key"]: r for r in chats}
    live = {
        (r["payload"].get("key") or f"{r['payload']['repo']}#{r['payload']['number']}").lower(): r["payload"]
        for r in db.get_raw_items("github", "jira")
    }
    my_reported_tickets = [
        r
        for r in db.get_raw_items("jira")
        if r["payload"].get("reported_by_me") or names.is_me(str(r["payload"].get("reporter") or ""))
    ]

    def view(row: dict[str, Any]) -> dict[str, str]:
        p = row["payload"]
        return {
            "time": localtime.local_weekday_minute(row["item_timestamp"]),
            "from": names.sender(p.get("sender") or p.get("from") or ""),
            "text": names.text(p.get("text") or p.get("body") or "")[:400],
        }

    def entry(item_id: str, title: str, sources: list[str], since: str, extra: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        rows = [by_key[s] for s in sources if s in by_key]
        places = {r["container"] for r in rows if r["source_type"] == "chat"}
        threads = {r["thread_id"] for r in rows}
        start = min([r["item_timestamp"] for r in rows], default=since)
        later = [r for r in chats if r["item_timestamp"] > start and r["source_key"] not in sources]
        near = [r for r in later if r["thread_id"] in threads]
        near += [r for r in later if r["container"] in places and r not in near]
        wanted = _words(title + " " + " ".join(view(r)["text"] for r in rows[:2]))
        scored = [(len(wanted & _words(view(r)["text"])), r) for r in later if r not in near[:SAME_PLACE]]
        scored = sorted((s for s in scored if s[0] >= 2), key=lambda s: -s[0])[:ELSEWHERE]
        picked = near[:SAME_PLACE] + [r for _, r in scored]
        picked.sort(key=lambda r: r["item_timestamp"])
        own = find_refs(title) | set(extra.pop("refs", [])) | set().union(*(find_refs(view(r)["text"]) for r in rows), set())
        own_refs[item_id] = sorted(r.lower() for r in own)
        refs = own | set().union(*(find_refs(view(r)["text"]) for r in picked + rows), set())
        states = [s for r in sorted(refs) if (s := _live(r, live))]
        # Surface Jira tickets I filed whose summary matches this ask (helps close "Create ticket" tasks).
        seen_keys = {s["ref"].lower() for s in states}
        matched_reported = []
        for jr in my_reported_tickets:
            jp = jr["payload"]
            jkey = str(jp.get("key") or "")
            if not jkey or jkey.lower() in seen_keys or jr["item_timestamp"] < start:
                continue
            overlap = len(wanted & _words(str(jp.get("summary") or "")))
            if overlap >= 2:
                matched_reported.append(
                    (overlap, {"ref": jkey, "summary": jp.get("summary", ""), "state": jp.get("status", ""), "reported_by": "me"})
                )
        matched_reported.sort(key=lambda x: -x[0])
        data = {"id": item_id, "title": title, **extra, "asked_in": [view(r) for r in rows[-4:]]}
        named = [r for r in sorted(own) if r in about.items]
        named = list(dict.fromkeys(named + [k for r in named if (k := about.ticket(r))]))
        if named:
            data["about"] = [about.entry(r, ABOUT_CHARS) for r in named[:6]]
        if states or matched_reported:
            data["live_states"] = (states + [m for _, m in matched_reported[:4]])[:10]
        return data, picked

    own_refs: dict[str, list[str]] = {}
    queue = []
    for t in db.get_tasks("source_id IS NULL AND COALESCE(scope, 'work') != 'personal' AND status NOT IN ('completed', 'cancelled')"):
        extra = {k: v for k, v in (("asked_by", t["requester"]), ("due", t["due_date"]), ("impact", t["impact"]),
                                   ("waiting", t["waiting_on_me"]), ("refs", t["refs"])) if v}
        meeting = [s for s in t["sources"] if s.startswith("transcript:")]
        if meeting:
            row = db.get_transcript_by_id(meeting[0].split(":", 1)[1])
            extra["from_meeting"] = row["title"] if row else ""
        queue.append(entry(t["id"], t["title"], t["sources"], t["first_seen"], extra))
    with db.connect() as conn:
        notes = [dict(n) for n in conn.execute("SELECT * FROM notes WHERE type = 'waiting' AND closed_at IS NULL")]
    for n in notes:
        queue.append(entry(n["id"], n["title"], json.loads(n["sources_json"]), n["first_seen"], {"promised_by": n["who"]}))

    head = {
        "today": localtime.local_weekday_minute(utc_now_iso()),
        "calendar": calendar_lines(db),
        "other_open_tasks": [
            {"id": t["id"], "title": t["title"]}
            for t in db.get_active_tasks()
            if t["source_id"] and (t.get("scope") or "work") != "personal"
        ],
    }
    out: list[tuple[str, dict[str, Any]]] = []
    items: list[dict[str, Any]] = []
    proofs: dict[str, str] = {}

    def flush() -> None:
        if items:
            text = REVIEW_RULES + json.dumps({**head, "items": items}, ensure_ascii=False, separators=(",", ":"))
            out.append((text, {"proofs": dict(proofs), "ids": [i["id"] for i in items],
                               "refs": {i["id"]: own_refs[i["id"]] for i in items}}))
            items.clear()
            proofs.clear()

    n = 0
    used = count(REVIEW_RULES + json.dumps(head, ensure_ascii=False))
    total = used
    for data, picked in queue:
        later = []
        for row in picked:
            n += 1
            proofs[f"r{n}"] = row["source_key"]
            later.append({"a": f"r{n}", **view(row)})
        data["later"] = later
        size = count(json.dumps(data, ensure_ascii=False))
        if items and (total + size > limit or len(items) >= max(1, limit // TOKENS_PER_ITEM)):
            mine = {m["a"]: proofs.pop(m["a"]) for m in later}
            flush()
            proofs.update(mine)
            total = used
        items.append(data)
        total += size
    flush()
    return out


def _closing_ref(proof: str, own: list[str], live: dict[str, dict[str, Any]]) -> bool:
    # Only a PR or ticket the ask itself names: any other finished one proves nothing.
    states = [live[r.lower()] for r in find_refs(proof) if r.lower() in live and r.lower() in own]
    return any(
        p.get("status_category") == "Done" or p.get("live_state") in ("MERGED", "CLOSED") for p in states
    )


def _filed_ticket_proof(proof: str, task: dict[str, Any] | None, live: dict[str, dict[str, Any]], names: Names) -> bool:
    """For 'create/file a ticket' tasks, a matching Jira ticket reported by me proves completion."""
    if not task or not re.search(r"\b(create|file|open|log|raise)\b.*\b(ticket|issue|jira|bug|task)\b", task["title"], re.IGNORECASE):
        return False
    wanted = _words(task["title"])
    for r in find_refs(proof):
        p = live.get(r.lower())
        if not p or "key" not in p:
            continue
        if not (p.get("reported_by_me") or names.is_me(str(p.get("reporter") or ""))):
            continue
        if len(wanted & _words(str(p.get("summary") or ""))) >= 2:
            return True
    return False


def _sender(db: WorkspaceDB, source: str) -> str:
    payload = (db.get_raw_item_payload(source) if source else None) or {}
    return payload.get("sender") or payload.get("from") or ""


def apply(db: WorkspaceDB, config: dict[str, Any], text: str, batch: dict[str, Any]) -> list[str]:
    """Applies what is proven. Anything else leaves its item as it was."""
    data = parse_reply(text)
    verdicts = data.get("verdicts")
    if not isinstance(verdicts, list):
        return []
    live = {
        (r["payload"].get("key") or f"{r['payload']['repo']}#{r['payload']['number']}").lower(): r["payload"]
        for r in db.get_raw_items("github", "jira")
    }
    tasks = {t["id"]: t for t in db.get_active_tasks() if (t.get("scope") or "work") != "personal"}
    ids = set(batch["ids"])
    names = Names(db, config)
    log: list[str] = []
    backup = db.create_backup(tag="pre-review")
    now = utc_now_iso()
    closed: set[str] = set()
    # Someone who mentioned me and got no reply outweighs the model's opinion.
    open_mentions = {i: unanswered(db, names, tasks[i]["sources"])[0] for i in ids if i in tasks}
    with db.connect() as conn:
        for v in verdicts:
            if not isinstance(v, dict) or not isinstance(v.get("id"), str) or v["id"] not in ids or v.get("verdict") not in VERDICTS:
                continue
            item_id, verdict, proof = v["id"], v["verdict"], str(v.get("proof") or "").strip()
            why = re.sub(r"\s+", " ", str(v.get("why") or ""))[:160]
            if not item_id.startswith("T-"):
                # For W-* (waiting on someone else), a later message alias from either side or a closed ref proves delivery.
                has_w_proof = proof in batch["proofs"] or _closing_ref(proof, batch["refs"].get(item_id, []), live)
                if verdict == "done" and not has_w_proof:
                    verdict = "maybe_done"
                if verdict in ("done", "past_event", "duplicate", "not_mine"):
                    conn.execute("UPDATE notes SET closed_at = ? WHERE id = ?", (now, item_id))
                    log.append(f"{item_id} closed ({verdict}): {why}")
                continue
            t = tasks.get(item_id)
            if t is None or t["source_id"] or item_id in closed:
                continue
            by_me = names.sender(_sender(db, batch["proofs"].get(proof, ""))) == "me"
            if (
                verdict == "done"
                and not by_me
                and not _closing_ref(proof, batch["refs"].get(item_id, []), live)
                and not _filed_ticket_proof(proof, t, live, names)
            ):
                verdict = "maybe_done"
            facts = {k: x for k, x in t["facts"].items() if k != "doubt"}
            due, quote, impact, waiting = t["due_date"], t["due_quote"], t["impact"], t["waiting_on_me"]
            # What I reopened or dated on the page is not the model's to change.
            mine = facts.get("my_due")
            asked = open_mentions.get(item_id, "")
            # A stale unanswered mention (>14 days quiet) should not forever block doubt/confirmation.
            age = datetime.now(timezone.utc) - localtime.parse_iso(t["last_activity"] or t["created_at"])
            stale_ask = age > timedelta(days=14)
            if v.get("due_applies") is False and due and not mine and (not asked or stale_ask):
                due, quote = None, ""
            if v.get("impact") in IMPACTS and IMPACTS.index(v["impact"]) < IMPACTS.index(impact):
                impact = v["impact"]
            if v.get("still_waiting") is False and (not asked or stale_ask):
                waiting = ""
            if (due, impact, waiting) != (t["due_date"], t["impact"], t["waiting_on_me"]):
                log.append(f"{item_id} corrected: {t['title']}")
            status, outcome = t["status"], t["outcome"]
            other = str(v.get("duplicate_of") or "")
            if "[reviewed]" in t["notes"]:
                pass
            elif verdict == "done":
                status, outcome = "completed", why or verdict
            elif verdict == "duplicate" and other != item_id and other in tasks and other not in closed:
                status, outcome = "cancelled", f"same as {other}"
                merged = list(dict.fromkeys(tasks[other]["sources"] + t["sources"]))
                tasks[other]["sources"] = merged
                conn.execute("UPDATE tasks SET sources_json = ? WHERE id = ?", (json.dumps(merged), other))
            elif verdict in DOUBTS and (not asked or stale_ask):
                facts["doubt"] = DOUBTS[verdict] + (f": {why}" if why else "")
            notes = t["notes"]
            if facts.get("doubt"):
                log.append(f"{item_id} to confirm ({facts['doubt']}): {t['title']}")
            if status != t["status"]:
                closed.add(item_id)
                notes = f"{notes}\n[{localtime.today()}] [reviewed] {outcome}".strip()
                log.append(f"{item_id} closed ({verdict}: {outcome}): {t['title']}")
            changed = item_id in closed or (
                status, outcome, notes, due, quote, impact, waiting, facts,
            ) != (
                t["status"], t["outcome"], t["notes"], t["due_date"], t["due_quote"],
                t["impact"], t["waiting_on_me"], t["facts"],
            )
            if changed:
                conn.execute(
                    "UPDATE tasks SET status = ?, outcome = ?, notes = ?, due_date = ?, due_quote = ?, impact = ?, "
                    "waiting_on_me = ?, facts_json = ?, completed_at = ?, closed_by = ?, updated_at = ? WHERE id = ?",
                    (status, outcome, notes, due, quote, impact, waiting, json.dumps(facts),
                     now if item_id in closed else None, "source" if item_id in closed else "", now, item_id),
                )
        if log:
            db.log_undo_point(conn, "review", backup, {"changes": len(log)})
    if not log:
        backup.unlink(missing_ok=True)
    return log
