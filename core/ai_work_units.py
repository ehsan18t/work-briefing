"""Route-independent, in-memory work manifest. No I/O or authorization decisions.

Construct from *current authoritative* source bytes/metadata (never runner-supplied
text). The caller must also check authorization, send state, and checkpoint writes.
The v1 wire recipe is pinned by tests/fixtures/ai/work_units.json.
"""
from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from dataclasses import dataclass, field


# These are recipe constants, not provider limits. Changes require a new format.
FORMAT = "wb-ai-work/v1"
PART_BYTES = 8192


class WorkMismatch(ValueError):
    """The reference is stale, malformed, or not for the authoritative input."""


def _hash_record(fields: list) -> str:
    # Array of Unicode scalar strings and small integers, no normalization, no
    # optional values. This encoding matches UTF-8 JSON.stringify(array).
    value = json.dumps(fields, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class SourceRef:
    workspace_id: str
    source_kind: str
    source_id: str
    source_revision: str


@dataclass(frozen=True, slots=True)
class UnitRef:
    unit_id: str
    ordinal: int
    start_byte: int
    end_byte: int  # exclusive; no overlap, even across legacy speaker turns


@dataclass(frozen=True, slots=True)
class PreparedWork:
    plan_id: str
    units: tuple[UnitRef, ...]
    _payload: bytes = field(repr=False, compare=False)

    def resolve(self, plan_id: str, unit: UnitRef) -> str:
        """Verify all fields against the frozen manifest before returning text."""
        if (
            plan_id != self.plan_id or not isinstance(unit, UnitRef)
            or not all(type(v) is int for v in (unit.ordinal, unit.start_byte, unit.end_byte))
            or not 0 <= unit.ordinal < len(self.units)
            or self.units[unit.ordinal] != unit
        ):
            raise WorkMismatch("work reference does not match current input")
        return self._payload[unit.start_byte:unit.end_byte].decode("utf-8")

    def after_checkpoint(self, plan_id: str, committed_ids: Sequence[str]) -> tuple[UnitRef, ...]:
        """Return uncommitted units, NOT permission to send them.

        Only pass the authoritative, durably validated prefix. Gate its next
        unit on outstanding sends/uncertain receipts separately. Never treat a
        missing, unreadable or legacy checkpoint as proof there were no sends.
        """
        if (
            plan_id != self.plan_id or not isinstance(committed_ids, (list, tuple))
            or len(committed_ids) > len(self.units)
            or any(key != self.units[i].unit_id for i, key in enumerate(committed_ids))
        ):
            raise WorkMismatch("checkpoint does not match current input")
        return self.units[len(committed_ids):]


def freeze_work(source: SourceRef, recipe_revision: str, text: str) -> PreparedWork:
    """Freeze exact, unnormalized UTF-8 bytes for ONE source and stage recipe.

    recipe_revision identifies the trusted stage/template/partition recipe.
    Keep optional context revisions and route settings out of the logical key.
    Recheck exact authorized render context and source-revision holds separately.
    Supply an opaque committed source_revision even when the bytes are unchanged.
    """
    labels = [source.workspace_id, source.source_kind, source.source_id,
              source.source_revision, recipe_revision]
    if any(not isinstance(s, str) or not s.strip() for s in labels) or not isinstance(text, str):
        raise ValueError("missing source metadata, recipe or text")
    try:
        payload = text.encode("utf-8")
        content_id = hashlib.sha256(payload).hexdigest()
        plan_id = _hash_record([FORMAT, *labels, content_id])
    except UnicodeEncodeError:
        raise ValueError("work input must be valid Unicode") from None
    units = []
    start = 0
    while start < len(payload):
        end = min(start + PART_BYTES, len(payload))
        if end < len(payload):
            # Prefer the last intact line ending in the latter half. A long
            # line is split only at a UTF-8 scalar boundary; CRLF stays intact.
            newline = payload.rfind(b"\n", start + PART_BYTES // 2, end)
            if newline >= 0:
                end = newline + 1
            else:
                while payload[end] & 0xC0 == 0x80:
                    end -= 1
                if payload[end - 1:end + 1] == b"\r\n":
                    end -= 1
        n = len(units)
        unit_id = _hash_record([FORMAT, plan_id, n, start, end])
        units.append(UnitRef(unit_id, n, start, end))
        start = end
    return PreparedWork(plan_id, tuple(units), payload)
