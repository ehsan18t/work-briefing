from __future__ import annotations

import json
import re
from collections import Counter
from typing import Any, Iterable

from core import jira_identity
from core.db import WorkspaceDB
from core.groups import estimate_tokens, find_refs

STORED_CHARS = 4000
SHARE = 0.08
TEMPLATE_PRS = 5
_KEY_RE = re.compile(r"\b[A-Z][A-Z0-9]{1,9}-0*[1-9]\d*\b")
_PREFIX_RE = re.compile(
    r"^(?:\w+(?:\([^)]*\))?!?:\s*|\[[^\]]*\]\s*:?\s*|[A-Z][A-Z0-9]{1,9}-\d+\s*[:\-|]*\s*)+"
)
_NUMBER_RE = re.compile(r"(?<![\w/&])#(\d{2,5})\b|\bPR[\s:-]*#?(\d{2,5})\b")
_VAGUE = set(
    "fix fixes fixed bug bugs issue issues update updates updated change changes changed review comments comment "
    "feedback address addressed wip misc cleanup refactor small minor some the and for with code test tests merge".split()
)
_BLOCKS = ("paragraph", "heading", "codeBlock", "tableRow", "blockCard", "bulletList", "orderedList")


def adf_text(node: Any) -> str:
    """Plain text of a Jira rich text document."""
    if isinstance(node, list):
        return "".join(adf_text(n) for n in node)
    if not isinstance(node, dict):
        return ""
    kind, attrs = node.get("type"), node.get("attrs") or {}
    if kind == "hardBreak":
        return "\n"
    if kind == "text":
        return str(node.get("text") or "")
    inner = adf_text(node.get("content") or [])
    inner += str(attrs.get("text") or attrs.get("shortName") or attrs.get("url") or "")
    if kind == "listItem":
        return "- " + inner.strip() + "\n"
    if kind in ("tableCell", "tableHeader"):
        return inner.strip() + " | "
    return inner.rstrip() + "\n" if kind in _BLOCKS else inner


def tidy(text: str) -> str:
    text = re.sub(r"<!--.*?-->|!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>", "", text or "", flags=re.DOTALL)
    lines = (re.sub(r"[ \t]+", " ", line).strip() for line in text.splitlines())
    return "\n".join(line for line in lines if line)


def save(db: WorkspaceDB, ref: str, text: str, parent: str = "") -> None:
    # Outside raw_items: an edited description must not reopen what I closed.
    with db.connect() as conn:
        conn.execute(
            "INSERT INTO details(ref, text, parent) VALUES (?, ?, ?) "
            "ON CONFLICT(ref) DO UPDATE SET text = excluded.text, parent = excluded.parent",
            (ref, tidy(text)[:STORED_CHARS], parent),
        )


def unknown_tickets(db: WorkspaceDB, projects: Iterable[str], site: str, issues: jira_identity.Issues, *, scoped: bool) -> list[str]:
    """Tickets that PR titles and messages name but no sync has read, newest first."""
    with db.connect() as conn:
        known = {r["ref"] for r in conn.execute("SELECT ref FROM details")}
    wanted = {p.upper() for p in projects}
    named: dict[str, None] = {}
    for row in reversed(db.get_raw_items("github", "chat", "gmail")):
        p = row["payload"]
        text = " ".join(str(p.get(k) or "") for k in ("title", "text", "subject", "body"))
        for ref in jira_identity.mentioned(text):
            if "://" not in ref and issues.ambiguous_key(ref):
                continue
            if "://" in ref and jira_identity.origin(ref) != site:
                continue
            key = ref.rsplit("/", 1)[-1]
            stored = jira_identity.issue_ref(site, key) if scoped else key
            if _KEY_RE.fullmatch(key) and key.split("-")[0] in wanted and stored not in known:
                named.setdefault(key, None)
    return list(named)


def clear_title(title: str, ticket: str) -> str:
    """The PR title without its prefix, or its ticket's title when that says nothing."""
    rest = _PREFIX_RE.sub("", title).strip()
    words = [w for w in re.findall(r"[a-z]{3,}", rest.lower()) if w not in _VAGUE]
    return rest[0].upper() + rest[1:] if len(words) >= 2 else ticket


def _shorten(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit].rsplit(None, 1)[0] + " ..."


def _same_line(line: str) -> str:
    return re.sub(r"\[[ xX]\]|\W+", " ", line).strip().lower()


class About:
    """What PRs and tickets are for, by ref as `find_refs` returns them."""

    def __init__(self, db: WorkspaceDB, config: dict[str, Any] | None = None):
        self.items: dict[str, dict[str, Any]] = {}
        self.numbers: dict[str, list[str]] = {}
        self.issues = jira_identity.Issues(db, config or {})
        for row in db.get_raw_items("github"):
            p = row["payload"]
            ref = f"{p['repo']}#{p['number']}".lower()
            self.items[ref] = p
            self.numbers.setdefault(str(p["number"]), []).append(ref)
        self.items.update((ref, row["payload"]) for ref, row in self.issues.rows.items())
        self.items.update((alias, self.items[ref]) for alias, ref in self.issues.aliases.items())
        with db.connect() as conn:
            self.details = {r["ref"]: dict(r) for r in conn.execute("SELECT * FROM details")}
        # A line that many PRs of one repository share comes from its template.
        self.shared: dict[str, Counter[str]] = {}
        for ref, d in self.details.items():
            if "#" in ref:
                lines = {_same_line(x) for x in d["text"].splitlines()}
                self.shared.setdefault(ref.split("#")[0], Counter()).update(lines)

    def ticket(self, ref: str) -> str:
        """The first known ticket a PR's title names."""
        refs = jira_identity.mentioned(self.items.get(ref, {}).get("title") or "") if "#" in ref else []
        return next((r for r in refs if r in self.items), "")

    def text(self, ref: str) -> str:
        text = (self.details.get(ref if "#" in ref else self.issues.resolve(ref)) or {}).get("text", "")
        if "#" not in ref:
            return text
        shared = self.shared.get(ref.split("#")[0], Counter())
        return "\n".join(
            line for line in text.splitlines()
            if not re.match(r"[-*] \[ \]", line) and _same_line(line) and shared[_same_line(line)] < TEMPLATE_PRS
        )

    def mentioned(self, text: str) -> dict[str, bool]:
        """Known PRs and tickets in a text, and whether only a bare number points at them."""
        found = {r: False for r in sorted(find_refs(text)) if r in self.items}
        bare = re.sub(r"https?://\S+|[\w.-]+/[\w.-]+#\d+", " ", text)
        for pair in _NUMBER_RE.findall(bare):
            refs = self.numbers.get(pair[0] or pair[1], [])
            if len(refs) == 1:
                found.setdefault(refs[0], True)
        return found

    def entry(self, ref: str, chars: int) -> dict[str, Any]:
        p = self.items[ref]
        if "key" in p:
            out = {"ref": ref, "title": p["summary"], "state": p["status"], "assigned_to": p["assignee"], "url": p["url"],
                   "parent": (self.details.get(self.issues.resolve(ref)) or {}).get("parent", "")}
        else:
            out = {"ref": ref, "title": p["title"], "state": p["live_state"], "author": p["author"],
                   "ticket": self.ticket(ref)}
        # A ticket with a description explains its PR better, and is listed on its own.
        if chars and not (out.get("ticket") and self.text(out["ticket"])):
            out["about"] = _shorten(self.text(ref), chars)
        return {k: v for k, v in out.items() if v}

    def block(self, texts: Iterable[str], tokens: int, chars: int = 700) -> list[dict[str, Any]]:
        """What the texts mention, within a token budget. Titles stay when descriptions do not fit."""
        refs: dict[str, bool] = {}
        for text in texts:
            for ref, guess in self.mentioned(text).items():
                refs[ref] = refs.get(ref, True) and guess
        for ref in list(refs):
            if ticket := self.ticket(ref):
                refs[ticket] = refs.get(ticket, True) and refs[ref]
        out: list[dict[str, Any]] = []
        for size in (chars, chars // 2, chars // 4, 0):
            out = [
                {**self.entry(ref, size), **({"matched_by": "number only"} if refs[ref] else {})}
                for ref in sorted(refs, key=lambda r: refs[r])
            ]
            if _tokens(out) <= tokens:
                return out
        while out and _tokens(out) > tokens:
            out.pop()
        return out


def _tokens(data: Any) -> int:
    return estimate_tokens(json.dumps(data, ensure_ascii=False))
