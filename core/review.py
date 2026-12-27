from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any

import yaml

from core import jira_identity, localtime, review_duplicates
from core.about import About
from core.db import WorkspaceDB, utc_now_iso
from core.extract import (
    Names,
    PatchError,
    _choose_meeting_who,
    _iso_str,
    _speaker_from_quote,
    calendar_lines,
    merge_evidence,
    parse_reply,
    unanswered,
)
from core.groups import find_refs
from core.meeting_links import strip_meeting_title_suffix, title_date_stamps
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
        return {"ref": ref, "url": p["url"], "state": p["status"], "assigned_to": p["assignee"]}
    return {"ref": ref, "state": p["live_state"], "my_review": p["my_review"], "author": p["author"]}


def _digest(values: Any) -> str:
    return hashlib.sha256(json.dumps(values, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def _instant(value: str | None) -> datetime | None:
    try:
        return localtime.parse_iso(value) if value and len(value) > 10 else None
    except ValueError:
        return None


def _normalize_evidence(item: dict[str, Any]) -> list[dict[str, Any]]:
    raw = item.get("evidence")
    if raw is None and "evidence_json" in item:
        try:
            raw = json.loads(item["evidence_json"] or "[]")
        except (TypeError, ValueError):
            raw = []
    if not isinstance(raw, list):
        return []
    return [{k: e[k] for k in sorted(e)} for e in raw if isinstance(e, dict)]


def _parse_meeting_doc(extracted_yaml: str | None) -> dict[str, Any] | None:
    if not extracted_yaml or not extracted_yaml.strip():
        return None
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
            return None
    return parsed if isinstance(parsed, dict) else None


def _legacy_meeting_view(
    item: dict[str, Any], tr_row: dict[str, Any], names: Names
) -> tuple[dict[str, str], bool] | None:
    """Resolve meeting provenance for pre-0019 rows without stored evidence_json."""
    doc = _parse_meeting_doc(tr_row.get("extracted_yaml"))
    if not doc:
        return None
    when_val = _iso_str(doc.get("meeting_date")) if doc.get("meeting_date") is not None else ""
    if not when_val:
        stamps = title_date_stamps(tr_row.get("title"))
        when_val = stamps[0] if len(stamps) == 1 else str(tr_row.get("item_timestamp") or "")
    time_str = localtime.local_weekday_minute(when_val) if len(when_val) > 10 and _instant(when_val) else when_val
    raw_title = _iso_str(doc.get("meeting_title")) or str(tr_row.get("title") or "").strip()
    meeting_title = strip_meeting_title_suffix(raw_title) or raw_title

    section_key = "waiting_on_others" if str(item["id"]).startswith("W-") else "my_action_items"
    raw_entries = doc.get(section_key)
    entries = raw_entries if isinstance(raw_entries, list) else []
    title_words = _words(str(item.get("title") or ""))
    req = str(item.get("requester") or item.get("who") or "").strip().lower()
    due_quote_raw = str(item.get("due_quote") or "").strip().lower()
    due_words = _words(due_quote_raw)

    scored: list[tuple[int, str, str]] = []
    for cand in entries:
        if isinstance(cand, dict):
            if section_key == "waiting_on_others":
                cand_text = _iso_str(cand.get("item"))
                cand_quote = _iso_str(cand.get("quote")) or cand_text
                cand_who = _choose_meeting_who(cand_quote, _iso_str(cand.get("owner")))
            else:
                cand_text = _iso_str(cand.get("task"))
                cand_quote = _iso_str(cand.get("quote")) or cand_text
                cand_who = _choose_meeting_who(cand_quote, _iso_str(cand.get("requester")))
        else:
            cand_text = _iso_str(cand)
            cand_quote = cand_text
            cand_who = _speaker_from_quote(cand_quote)
        if not cand_quote:
            continue
        cand_words = _words(f"{cand_text} {cand_quote}")
        overlap = len(title_words & cand_words)
        dq_exact = bool(due_quote_raw) and due_quote_raw in cand_quote.lower()
        dq_overlap = len(due_words & cand_words)
        req_hit = bool(req and cand_who and (req in cand_who.lower() or cand_who.lower() in req))
        if dq_exact or overlap >= 1 or (len(entries) == 1 and req_hit):
            score = (10 if dq_exact else 0) + overlap * 3 + dq_overlap * 2 + (2 if req_hit else 0)
            scored.append((score, cand_who, cand_quote))

    if scored:
        scored.sort(key=lambda s: -s[0])
        if len(scored) == 1 or scored[0][0] > scored[1][0]:
            _, cand_who, cand_quote = scored[0]
            out: dict[str, str] = {
                "time": time_str,
                "from": names.sender(cand_who) if cand_who else "",
                "text": cand_quote[:400],
            }
            if meeting_title:
                out["meeting"] = meeting_title
            return out, True

    summary = _iso_str(doc.get("summary"))
    if summary:
        out = {"time": time_str, "from": "", "text": summary[:400]}
        if meeting_title:
            out["meeting"] = meeting_title
        return out, False
    return None


def _ask_bound(value: str | None) -> datetime | None:
    # A date without a time does not establish whether a same-day reply was later.
    if value and len(value) == 10:
        try:
            return localtime.parse_iso(localtime.day_start_utc(value, plus_days=1)) - timedelta(microseconds=1)
        except ValueError:
            return None
    return _instant(value)


class _Sources:
    """Build seeds this from the prompt inputs; apply reads only the cited rows and ask sources."""

    def __init__(self, db: WorkspaceDB, rows: list[dict[str, Any]] | None = None) -> None:
        self.db = db
        self.rows: dict[str, dict[str, Any] | None] = {r["source_key"]: r for r in (rows or [])}
        self.versions: dict[str, str | None] = {}

    def get(self, key: str) -> dict[str, Any] | None:
        if key not in self.rows:
            with self.db.connect() as conn:
                if key.startswith("transcript:"):
                    row = conn.execute("SELECT modified_time AS item_timestamp, title, extracted_yaml FROM transcripts WHERE file_id = ?",
                                       (key.split(":", 1)[1],)).fetchone()
                else:
                    row = conn.execute("SELECT * FROM raw_items WHERE source_key = ?", (key,)).fetchone()
            self.rows[key] = dict(row) if row is not None else None
        return self.rows[key]

    def version(self, key: str) -> str | None:
        if key not in self.versions:
            row = self.get(key)
            fields = ("title", "item_timestamp", "extracted_yaml") if key.startswith("transcript:") else (
                "source_type", "thread_id", "container", "item_timestamp", "modified_token", "payload_json",
            )
            self.versions[key] = _digest([row[f] for f in fields]) if row else None
        return self.versions[key]

    def anchor(self, item: dict[str, Any]) -> tuple[str, datetime | None]:
        keys = item["sources"]
        stamps = []
        document_edits = set()
        for key in keys:
            row = self.get(key) or {}
            when = row.get("item_timestamp")
            if key.startswith("transcript:"):
                # As in the extraction prompt, a dated meeting title is better evidence
                # than a Google Doc's subsequent modification (also stored as last_activity).
                day = re.search(r"\b(\d{4}/\d{2}/\d{2})\b", row.get("title", ""))
                if day:
                    document_edits.add(_instant(when))
                    when = day[1].replace("/", "-")
            stamps.append(_ask_bound(when))
            if row.get("source_type") == "chat":
                p = row.get("payload") or json.loads(row["payload_json"])
                if p.get("edited_at"):
                    stamps.append(_ask_bound(p["edited_at"]))
        fallback = _ask_bound(item.get("last_activity") or item.get("first_seen") or item.get("created_at"))
        # Waiting-note first_seen is insertion time, not when its historical promise was made.
        if not stamps or (item.get("last_activity") and fallback not in document_edits):
            stamps.append(fallback)
        # A missing declared source might be a newer ask. Don't grant event proof on a guess.
        latest = None if None in stamps else max(stamps)
        binding = [item["id"], item["title"], item.get("kind"), item.get("status"), item.get("requester", item.get("who")),
                   item.get("refs", []), item.get("first_seen"), item.get("last_activity"),
                   [(k, self.version(k)) for k in keys], _normalize_evidence(item)]
        return _digest(binding), latest


def _space(row: dict[str, Any]) -> str:
    if row["source_type"] != "chat":
        return ""  # Gmail's container is the entire mailbox, not a conversation.
    match = re.match(r"chat:(spaces/[^/]+)/messages/", row["source_key"])
    return match[1] if match else (row["container"] or "").strip()


def _thread(row: dict[str, Any]) -> tuple[str, str, str] | None:
    thread = (row["thread_id"] or "").strip()
    return (row["source_type"], _space(row), thread) if thread else None


def _waiting(db: WorkspaceDB) -> list[dict[str, Any]]:
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM notes WHERE type = 'waiting' AND closed_at IS NULL").fetchall()
    out: list[dict[str, Any]] = []
    for n in rows:
        d = dict(n)
        out.append({
            **d,
            "sources": json.loads(d["sources_json"] or "[]"),
            "evidence": _normalize_evidence(d),
        })
    return out


def _asks_to_file(item: dict[str, Any]) -> bool:
    return bool(re.search(
        r"\b(create|file|open|log|raise)\b.*\b(ticket|issue|jira|bug|task)\b", item["title"], re.IGNORECASE,
    ))


def _separate_delivery(title: str) -> bool:
    # A terminal state can satisfy its named objective, not a separately requested
    # deliverable about it. The model still judges semantics; this covers explicit follow-ups.
    return bool(re.search(
        r"\bfollow[- ]?up\b|\b(send|share|write|draft|post|publish|prepare|create|deliver|circulate)\b"
        r"[^.!?]*?\b(e-?mails?|messages?|announcements?|summar(?:y|ies)|reports?|slides?|write[- ]?ups?|notes?|recaps?|documents?|"
        r"files?|pdfs?|handouts?|attachments?)\b",
        title, re.IGNORECASE,
    ))


def build(db: WorkspaceDB, config: dict[str, Any], count: Any, limit: int) -> list[tuple[str, dict[str, Any]]]:
    """Prompts paired with their item-scoped, versioned evidence (also saved by the manual CLI)."""
    names = Names(db, config)
    about = About(db, config)
    chats = db.get_raw_items("chat", "gmail")
    prs = db.get_raw_items("github")
    issues = about.issues
    sources = _Sources(db, chats + prs + list(issues.rows.values()))
    times = {r["source_key"]: _instant(r["item_timestamp"]) for r in chats}
    by_key = {r["source_key"]: r for r in chats}
    live_rows = {f"{r['payload']['repo']}#{r['payload']['number']}".lower(): r for r in prs}
    live_rows.update((ref.lower(), row) for ref, row in issues.rows.items())
    live_rows.update((alias.lower(), issues.rows[ref]) for alias, ref in issues.aliases.items())
    live = {ref: r["payload"] for ref, r in live_rows.items()}
    reported = [(ref, p, jira_identity.event_time(p.get("created"))) for ref, row in issues.rows.items()
                if (p := row["payload"]).get("reported_by_me", names.is_me(str(p.get("reporter") or "")))]

    def view(row: dict[str, Any]) -> dict[str, str]:
        p = row["payload"]
        return {
            "time": localtime.local_weekday_minute(row["item_timestamp"]),
            **({"edited": localtime.local_weekday_minute(p["edited_at"])} if _instant(p.get("edited_at")) else {}),
            "from": names.sender(p.get("sender") or p.get("from") or ""),
            "text": names.text(p.get("text") or p.get("body") or "")[:400],
        }

    seq = 0

    def entry(item: dict[str, Any], extra: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
        nonlocal seq
        title, keys = item["title"], item["sources"]
        anchor, start = sources.anchor(item)
        rows = [by_key[s] for s in keys if s in by_key]
        stored_meeting_by_source: dict[str, list[dict[str, str]]] = {}
        extra_meeting_views: list[dict[str, str]] = []
        for e in _normalize_evidence(item):
            src = str(e.get("source") or "")
            if not src.startswith("transcript:") and e.get("type") != "meeting":
                continue
            when_val = str(e.get("when") or "")
            time_str = localtime.local_weekday_minute(when_val) if len(when_val) > 10 and _instant(when_val) else when_val
            who_val = str(e.get("who") or "")
            m_view: dict[str, str] = {
                "time": time_str,
                "from": names.sender(who_val) if who_val else "",
                "text": str(e.get("quote") or "")[:400],
            }
            if e.get("where"):
                m_view["meeting"] = str(e["where"])
            if e.get("why"):
                m_view["why"] = str(e["why"])
            if src in keys:
                stored_meeting_by_source.setdefault(src, []).append(m_view)
            else:
                extra_meeting_views.append(m_view)

        asked_in: list[dict[str, str]] = []
        meeting_texts: list[str] = []
        specific_meeting_texts: list[str] = []
        seen_keys: set[str] = set()
        for k in keys:
            if k in seen_keys:
                continue
            seen_keys.add(k)
            if k in by_key:
                asked_in.append(view(by_key[k]))
            elif k.startswith("transcript:"):
                if k in stored_meeting_by_source:
                    for mv in stored_meeting_by_source[k]:
                        asked_in.append(mv)
                        if mv.get("text"):
                            meeting_texts.append(mv["text"])
                            specific_meeting_texts.append(mv["text"])
                else:
                    tr_row = sources.get(k)
                    if tr_row:
                        res = _legacy_meeting_view(item, tr_row, names)
                        if res is not None:
                            mv, is_specific = res
                            asked_in.append(mv)
                            if mv.get("text"):
                                meeting_texts.append(mv["text"])
                                if is_specific:
                                    specific_meeting_texts.append(mv["text"])
        for mv in extra_meeting_views:
            asked_in.append(mv)
            if mv.get("text"):
                meeting_texts.append(mv["text"])
                specific_meeting_texts.append(mv["text"])

        threads = {t for r in rows if (t := _thread(r))}
        places = {s for r in rows if (s := _space(r))}
        unthreaded = {s for r in rows if not _thread(r) and (s := _space(r))}
        later = [r for r in chats if start and (when := times[r["source_key"]]) and when > start and r["source_key"] not in keys]
        near = [r for r in later if _thread(r) in threads]
        # Don't pool known distinct threads, empty IDs, or same-named spaces.
        near += [r for r in later if _space(r) in (unthreaded if _thread(r) else places) and r not in near]
        wanted = _words(title + " " + " ".join([*(view(r)["text"] for r in rows[:2]), *meeting_texts[:4]]))
        scored = [(len(wanted & _words(view(r)["text"])), r) for r in later if r not in near[:SAME_PLACE]]
        scored = sorted((s for s in scored if s[0] >= 2), key=lambda s: -s[0])[:ELSEWHERE]
        picked = near[:SAME_PLACE] + [r for _, r in scored]
        picked.sort(key=lambda r: times[r["source_key"]])
        own = jira_identity.with_context(
            find_refs(title) | set(item.get("refs", [])),
            (ref for t in [*(view(r)["text"] for r in rows), *specific_meeting_texts] for ref in find_refs(t)),
        )
        source_texts = [str(r["payload"].get(f) or "") for r in rows for f in ("subject", "body", "text")]
        own = jira_identity.bind(own, source_texts)
        denied = (
            issues.unbound_meeting_refs(db, keys, own)
            | (own & jira_identity.unsupported_keys([title, *source_texts, *specific_meeting_texts]))
        )
        refs = jira_identity.with_context(own, (ref for r in picked for ref in find_refs(view(r)["text"]))) - denied
        states = [state for ref in sorted(refs) if (state := _live(ref, live))]
        # A filed ticket must be reported by me, match this ask, and have been *created* afterwards.
        # An update to an older ticket (or an unknown creation date) does not establish filing.
        matched = []
        if item["id"].startswith("T-") and _asks_to_file(item) and start:
            subject = _words(title) - {"jira", "ticket", "tickets", "issue", "issues", "file", "open", "raise", "task"}
            named_issues = {r for r in own if "#" not in r}
            for ref, jp, created in reported:
                # Filing the same-numbered ticket on a different site does not satisfy
                # an explicitly named ask. With no named ticket, never guess a shared key.
                display = next((r for r in sorted(named_issues) if r not in denied and issues.resolve(r) == ref), "")
                if not display and not named_issues and issues.resolve(jp["key"]) == ref:
                    display = jp["key"]
                if not display:
                    continue
                overlap = len(subject & _words(str(jp.get("summary") or "")))
                if created and created > start and overlap >= 2:
                    matched.append((overlap, {"ref": display, "url": jp["url"], "summary": jp["summary"], "state": jp["status"],
                                              "reported_by": "me", "filed_at": localtime.local_weekday_minute(jp["created"])}))
        matched.sort(key=lambda m: -m[0])
        filed = {m["ref"].lower(): m for _, m in matched}
        for state in states:
            state.update(filed.get(state["ref"].lower(), {}))
        shown = {s["ref"].lower() for s in states}
        states = (states + [m for ref, m in filed.items() if ref not in shown][:4])[:10]
        data = {"id": item["id"], "title": title, **extra, "asked_in": asked_in[-4:]}
        named = [r for r in sorted(own - denied) if r in about.items]
        named = list(dict.fromkeys(named + [k for r in named if (k := about.ticket(r))]))
        if named:
            data["about"] = [about.entry(r, ABOUT_CHARS) for r in named[:6]]
        # A source can contain several asks. Don't deny an explicitly named terminal
        # objective just because the same source also requested a separate artifact.
        terminal_title = re.match(r"\s*(?:merge|close|finish|resolve|land)\b", title, re.IGNORECASE)
        separate = _separate_delivery(title) or (
            not terminal_title and any(_separate_delivery(t) for t in [*(view(r)["text"] for r in rows), *specific_meeting_texts])
        )
        allowed_refs = {}
        if states:
            data["live_states"] = states
            own_lower = {r.lower() for r in own}
            # One terminal receipt cannot settle an ask explicitly naming both
            # same-numbered issues.
            sites_per_key: dict[str, set[str]] = {}
            for name in own:
                if link := jira_identity.browse_ref(name):
                    sites_per_key.setdefault(link.rsplit("/", 1)[-1], set()).add(link)
            for state in states:
                ref = state["ref"].lower()
                p = live[ref]
                finished = p.get("status_category") == "Done" or p.get("live_state") in ("MERGED", "CLOSED")
                state_proves = ref in own_lower and finished and not _asks_to_file(item) and not separate
                if len(sites_per_key.get(p.get("key", ""), ())) > 1:
                    continue
                if ref in filed or state_proves:
                    key = live_rows[ref]["source_key"]
                    allowed_refs[ref] = [key, sources.version(key), "filed" if ref in filed else "state"]
        aliases = {}
        data["later"] = []
        for row in picked:
            seq += 1
            alias, key = f"r{seq}", row["source_key"]
            shown_message = view(row)
            aliases[alias] = [key, sources.version(key), shown_message["from"] == "me"]
            data["later"].append({"a": alias, **shown_message})
        return data, {"anchor": anchor, "messages": aliases, "refs": allowed_refs}

    queue = []
    for t in db.get_tasks("source_id IS NULL AND COALESCE(scope, 'work') != 'personal' AND status NOT IN ('completed', 'cancelled')"):
        extra = {k: v for k, v in (("asked_by", t["requester"]), ("due", t["due_date"]), ("impact", t["impact"]),
                                   ("waiting", t["waiting_on_me"])) if v}
        meeting = [s for s in t["sources"] if s.startswith("transcript:")]
        if meeting:
            extra["from_meeting"] = (sources.get(meeting[0]) or {}).get("title", "")
        queue.append(entry(t, extra))
    for n in _waiting(db):
        queue.append(entry(n, {"promised_by": n["who"]}))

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
    evidence: dict[str, Any] = {}

    def flush() -> None:
        if items:
            text = REVIEW_RULES + json.dumps({**head, "items": items}, ensure_ascii=False, separators=(",", ":"))
            scoped = any(key.startswith("jira:") for item in evidence.values() for key, _, _ in item["refs"].values())
            out.append((text, {"version": 3 if scoped else 2, "ids": list(evidence), "items": dict(evidence)}))
            items.clear()
            evidence.clear()

    used = count(REVIEW_RULES + json.dumps(head, ensure_ascii=False))
    total = used
    for data, allowed in queue:
        size = count(json.dumps(data, ensure_ascii=False))
        if items and (total + size > limit or len(items) >= max(1, limit // TOKENS_PER_ITEM)):
            flush()
            total = used
        items.append(data)
        evidence[data["id"]] = allowed
        total += size
    flush()
    return out


def _proven(proof: str, allowed: dict[str, Any], sources: _Sources, names: Names, waiting: bool,
            start: datetime | None, issues: jira_identity.Issues) -> bool:
    message = allowed["messages"].get(proof)
    if message:
        key, version, shown_as_me = message
        row = sources.get(key)
        if not row or sources.version(key) != version or not start or not (when := _instant(row["item_timestamp"])) or when <= start:
            return False
        p = json.loads(row["payload_json"])
        return waiting or (shown_as_me and names.sender(p.get("sender") or p.get("from") or "") == "me")
    receipt = allowed["refs"].get(proof.lower())  # A single displayed ref, not incidental refs embedded in prose.
    if not receipt:
        return False
    key, version, kind = receipt
    if key.startswith("jira:"):
        # A newly configured/observed second site can invalidate a bare alias
        # even when the cited raw row's own bytes did not change.
        current = issues.row(proof)
        if not current or current["source_key"] != key:
            return False
    row = sources.get(key)
    if not row or sources.version(key) != version:
        return False
    p = json.loads(row["payload_json"])
    if kind == "filed":
        created = jira_identity.event_time(p.get("created"))
        return bool(created and start and created > start and p.get("reported_by_me", names.is_me(str(p.get("reporter") or ""))))
    return p.get("status_category") == "Done" or p.get("live_state") in ("MERGED", "CLOSED")


def apply(db: WorkspaceDB, config: dict[str, Any], text: str, batch: dict[str, Any]) -> list[str]:
    """Applies what is proven. Anything else leaves its item as it was."""
    if not isinstance(batch, dict) or batch.get("version") not in (2, 3) or not isinstance(batch.get("items"), dict):
        raise PatchError("This saved review has no item-scoped evidence. Run review-next --rebuild and answer the new prompt.")
    verdicts = parse_reply(text).get("verdicts")
    if not isinstance(verdicts, list) or not verdicts:
        return []
    log: list[str] = []
    now = utc_now_iso()
    closed: set[str] = set()
    with db.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        names = Names(db, config)
        sources = _Sources(db)
        issues = jira_identity.Issues(db, config)
        tasks = {t["id"]: t for t in db.get_active_tasks() if (t.get("scope") or "work") != "personal"}
        waiting_notes = {n["id"]: n for n in _waiting(db)}
        allowed = batch["items"]
        ready = {}
        cutoffs = {}
        for item_id, evidence in allowed.items():
            item = tasks.get(item_id) or waiting_notes.get(item_id)
            if item and not item.get("source_id"):
                anchor, cutoff = sources.anchor(item)
                if anchor == evidence["anchor"]:
                    ready[item_id] = evidence
                    cutoffs[item_id] = cutoff
        # Validate all note dispositions first. A duplicate cannot cite a survivor also
        # proposed for closure in this batch (including chains, cycles and either verdict order).
        decisions = []
        for v in verdicts:
            if not isinstance(v, dict) or not isinstance(v.get("id"), str) or v["id"] not in ready or v.get("verdict") not in VERDICTS:
                continue
            item_id, verdict = v["id"], v["verdict"]
            if verdict == "done":
                proof = str(v.get("proof") or "").strip()
                if not _proven(proof, ready[item_id], sources, names, item_id in waiting_notes, cutoffs[item_id], issues):
                    verdict = "maybe_done"
            decisions.append((item_id, verdict, v))
        ending = {i for i, verdict, _ in decisions if i in waiting_notes and verdict in ("done", "past_event", "not_mine", "duplicate")}
        # Someone who mentioned me and got no reply outweighs the model's opinion.
        open_mentions = {i: unanswered(db, names, tasks[i]["sources"])[0] for i in ready if i in tasks}
        backup = db.create_backup(tag="pre-review")
        for item_id, verdict, v in decisions:
            if item_id in closed or item_id not in ready:
                continue
            why = re.sub(r"\s+", " ", str(v.get("why") or ""))[:160]
            if item_id in waiting_notes:
                if verdict == "duplicate":
                    other = str(v.get("duplicate_of") or "")
                    if other not in waiting_notes or other not in ready or other in ending:
                        continue
                    owner, survivor = waiting_notes[item_id], waiting_notes[other]
                    promisors = {" ".join(n["who"].casefold().split()) for n in (owner, survivor) if n["who"].strip()}
                    if len(promisors) > 1:
                        continue
                    review_duplicates.remember(conn, owner, survivor, now)
                if verdict in ("done", "past_event", "duplicate", "not_mine"):
                    conn.execute("UPDATE notes SET closed_at = ? WHERE id = ? AND type = 'waiting' AND closed_at IS NULL", (now, item_id))
                    log.append(f"{item_id} closed ({verdict}): {why}")
                    closed.add(item_id)
                continue
            t = tasks[item_id]
            facts = {k: x for k, x in t["facts"].items() if k != "doubt"}
            due, quote, impact, waiting = t["due_date"], t["due_quote"], t["impact"], t["waiting_on_me"]
            # What I reopened or dated on the page is not the model's to change.
            mine = facts.get("my_due")
            asked = open_mentions.get(item_id, "")
            # A stale unanswered mention (>14 days quiet) should not forever block doubt/confirmation.
            activity = _instant(t["last_activity"] or t["created_at"])
            stale_ask = activity is not None and datetime.now(timezone.utc) - activity > timedelta(days=14)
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
                prev_evidence = _normalize_evidence(tasks[other])
                merged_evidence = merge_evidence(prev_evidence, _normalize_evidence(t))
                if merged != tasks[other]["sources"] or _normalize_evidence({"evidence": merged_evidence}) != prev_evidence:
                    ready.pop(other, None)  # A same-batch merge changed the ask after its prompt was built.
                tasks[other]["sources"] = merged
                tasks[other]["evidence"] = merged_evidence
                conn.execute(
                    "UPDATE tasks SET sources_json = ?, evidence_json = ? WHERE id = ?",
                    (json.dumps(merged), json.dumps(merged_evidence, ensure_ascii=False), other),
                )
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
