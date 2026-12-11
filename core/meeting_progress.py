"""Meeting extraction receipts. Task evidence stays a canonical transcript source.

An extracted transcript's exported_batch_id points to its last accepted slice.
That patch's receipt covers the whole accepted set, not just a prefix (salvage can
leave holes). Snapshots already write tasks and patch logs before transcripts.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3

# Unlike the public source key, a processing key identifies one occurrence.
WorkKey = str | tuple[str, str, int]

# Baseline writers only queue 'extracted'. They must never receive a half-consumed
# meeting and mistake their next prefix for the whole file.
PARTIAL = "partially_bundled"
WIRE_PREFIX = "B-M1-"
_ARCHIVE = "superseded-meeting/"


def pending_count(by_status: dict[str, int]) -> int:
    return by_status.get("extracted", 0) + by_status.get(PARTIAL, 0)


def manifest_key(batch_id: str) -> str:
    # Legacy apply (even --salvage) looks up the wire ID literally. Keep new
    # meeting manifests out of that namespace; audit records retain the wire ID.
    return "meeting-v1/" + batch_id if batch_id.startswith(WIRE_PREFIX) else batch_id


def archived_key(batch_id: str) -> str:
    return _ARCHIVE + batch_id


def install_local_guard(conn: sqlite3.Connection) -> None:
    # Old CLI may have rendered a slice before FA1 claimed the file, but be
    # registering it *afterwards* (e.g. delayed token counting). Its code can't
    # check our receipt. Refuse that late legacy registration at the boundary.
    # Snapshot write-back copies rows, never this local SQLite trigger.
    conn.execute(f"""
        CREATE TRIGGER IF NOT EXISTS guard_legacy_meeting_export
        BEFORE INSERT ON batches
        WHEN NEW.id GLOB 'B-*' AND EXISTS (
            SELECT 1 FROM json_each(NEW.aliases_json) AS a
            JOIN transcripts AS t ON t.file_id = substr(a.value, length('transcript:') + 1)
            WHERE a.type = 'text' AND a.value GLOB 'transcript:*' AND
                (t.status = '{PARTIAL}' OR (t.status = 'bundled' AND t.exported_batch_id GLOB '{WIRE_PREFIX}*'))
        ) AND NOT EXISTS (SELECT 1 FROM batches WHERE id = NEW.id)
          AND NOT EXISTS (SELECT 1 FROM patch_logs WHERE batch_id = NEW.id)
        BEGIN
            SELECT RAISE(ABORT, 'Meeting already handled by the updated engine. Re-export pending work with that engine.');
        END
    """)


def supersede_legacy(conn: sqlite3.Connection, sources: set[str]) -> None:
    """Retain obsolete export manifests, but make their wire IDs unresolvable by old apply."""
    if sources:
        conn.execute(
            "UPDATE batches SET id = ? || id WHERE id GLOB 'B-*' "
            "AND id NOT IN (SELECT batch_id FROM patch_logs WHERE batch_id IS NOT NULL) "
            "AND EXISTS (SELECT 1 FROM json_each(batches.aliases_json) "
            "WHERE value IN (SELECT value FROM json_each(?)))",
            (_ARCHIVE, json.dumps(sorted(sources))),
        )


def version(when: str, extracted_yaml: str) -> str:
    return hashlib.sha256((when + "\0" + extracted_yaml).encode()).hexdigest()


def ranges(indices: set[int]) -> list[list[int]]:
    """Half-open runs keep cumulative receipts small for long meetings."""
    out: list[list[int]] = []
    for i in sorted(indices):
        if out and out[-1][1] == i:
            out[-1][1] = i + 1
        else:
            out.append([i, i + 1])
    return out


def accepted(conn: sqlite3.Connection, transcript: sqlite3.Row, source: str, revision: str) -> set[int]:
    batch_id = transcript["exported_batch_id"]
    if not batch_id and transcript["status"] != PARTIAL:
        return set()
    row = conn.execute("SELECT summary_json FROM patch_logs WHERE batch_id = ? ORDER BY id DESC LIMIT 1", (batch_id,)).fetchone()
    receipt = json.loads(row[0]).get("meetings", {}).get(source) if row else None
    if not receipt or receipt["version"] != revision:
        raise ValueError("Missing or mismatched meeting progress. Restore the matching workspace backup before continuing.")
    return {i for start, end in receipt["accepted"] for i in range(start, end)}
