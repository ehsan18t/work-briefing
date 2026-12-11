"""Three-way merge for an existing task, in the same ownership units as edit_task."""
from __future__ import annotations

import json
from decimal import Decimal
from typing import Any

from jobs.snapshot_checkpoint import StaleSnapshot

_MISSING = object()
_RECOVERY_CONFLICT = "The local task changed during checkpoint recovery; kept it untouched."
_OPAQUE_CONFLICT = "Cannot reconcile conflicting task edits with unreadable or non-object facts_json."


def _object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate JSON keys")
    return obj


def _number(text: str) -> float:
    value = float(text)
    # Never round or emit a non-JSON Infinity while re-encoding an unrelated fact.
    if not Decimal(text).is_finite() or Decimal(str(value)) != Decimal(text):
        raise ValueError("number cannot be re-encoded without loss")
    return value


def _facts(raw: Any) -> dict[str, Any] | None:
    try:
        obj = json.loads(raw, object_pairs_hook=_object, parse_float=_number, parse_constant=_number)
        return obj if isinstance(obj, dict) else None
    except (TypeError, ValueError, RecursionError):
        return None


def _same(a: Any, b: Any) -> bool:
    """JSON equality, including inside an atomic list/object; true is not the number 1."""
    if a is b:
        return True
    if type(a) is not type(b):
        return type(a) in (int, float) and type(b) in (int, float) and Decimal(str(a)) == Decimal(str(b))
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_same(x, b[k]) for k, x in a.items())
    if isinstance(a, (tuple, list)):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


def _choose(base: Any, local: Any, remote: Any, conflict: str | None) -> Any:
    if _same(local, base) or _same(local, remote):
        return remote
    if _same(remote, base):
        return local
    if conflict:
        raise StaleSnapshot(conflict)
    return remote  # Concurrent change to the same unit: the website wins, including deletion.


def merge_task(base: dict, local: dict, remote: dict, *, recovering: bool = False) -> dict:
    """Merge columns and top-level fact keys. Ownership/value/evidence move as one unit.

    A changed website unit wins over the runner, not over unrelated runner edits.
    If a website revision advanced and a group is already user-owned, a same-value
    reaffirmation is indistinguishable from an edit to another field. Keep that
    published group in this tie; with no intervening revision, local feedback works.
    When recovering a receipt neither side may silently erase a newer private edit:
    use the same units, but stop on divergent edits instead of choosing a winner.
    """
    rows = (base, local, remote)
    conflict = _RECOVERY_CONFLICT if recovering else None
    newer_web = not recovering and int(remote.get("revision") or 1) > int(base.get("revision") or 1)
    result: dict[str, Any] = {}
    result_facts: dict[str, Any] = {}
    maps = [_facts(row.get("facts_json", "{}")) for row in rows]

    def group(columns: tuple[str, ...], keys: tuple[str, ...] = (), *,
              owned: bool = False, on_conflict: str | None = conflict) -> None:
        # Use the downloaded schema: a pre-priority workspace need not have user_priority.
        cols = [c for c in columns if c in base]
        values = [tuple(row[c] for c in cols) for row in rows]
        if keys:  # Only requested for known maps.
            values = [v + tuple(facts.get(k, _MISSING) for k in keys) for v, facts in zip(values, maps)]
        if newer_web and owned and not _same(values[1], values[0]) and not _same(values[1], values[2]):
            if on_conflict:  # Opaque data cannot be silently discarded.
                raise StaleSnapshot(on_conflict)
            chosen = values[2]
        else:
            chosen = _choose(*values, on_conflict)
        result.update(zip(cols, chosen))
        result_facts.update((k, v) for k, v in zip(keys, chosen[len(cols):]) if v is not _MISSING)

    group(("title", "user_title"), owned=remote.get("user_title") == 1)
    group(("priority", "user_priority"), owned=remote.get("user_priority") == 1)
    latest = maps[2]
    if any(facts is None for facts in maps):
        # No trustworthy key comparison. Preserve exact bytes and any associated
        # due/project ownership as an opaque unit. Refuse competing changes.
        unknown_or_owned = latest is None or bool(latest.get("my_due") or latest.get("user_project"))
        group(("facts_json", "due_date", "due_quote", "project"),
              owned=unknown_or_owned, on_conflict=conflict or _OPAQUE_CONFLICT)
    else:
        due_keys = ("my_due", "ai_due")
        project_keys = ("user_project",)
        group(("due_date", "due_quote"), due_keys, owned=bool(latest.get("my_due")))
        group(("project",), project_keys, owned=bool(latest.get("user_project")))
        for k in set().union(*maps).difference(due_keys, project_keys):
            chosen = _choose(*(facts.get(k, _MISSING) for facts in maps), conflict)
            if chosen is not _MISSING:
                result_facts[k] = chosen
        if "facts_json" in base:
            # Prefer the current representation when nothing semantically changed:
            # whitespace/key order alone must not manufacture a revision.
            for row, facts in reversed(list(zip(rows, maps))):
                if _same(result_facts, facts):
                    result["facts_json"] = row["facts_json"]
                    break
            else:
                result["facts_json"] = json.dumps(result_facts, sort_keys=True, separators=(",", ":"), allow_nan=False)

    for c in base:
        if c not in result:
            result[c] = _choose(base[c], local[c], remote[c], conflict)
    return result
