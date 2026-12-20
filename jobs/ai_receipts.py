"""Real SQLite fixture for one hosted-AI transcript unit. No production callers.

An independently pinned workspace, one current whole transcript, and no context.
The applied result is an inert list of typed evidence spans, not a legacy transcript
extraction or a task/note mutation. No raw reply or source text enters its receipt.
Only a trusted test provisioner calls install_synthetic_schema; it is NOT a workspace
migration. A workspace receipt is never permission to generate or spend. A Worker
must verify its own control-store attempt, scope and state independently.
"""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Callable
from contextlib import closing

from core.ai_work_units import PART_BYTES, SourceRef, freeze_work
from jobs.ai_client import Evidence, Lease, Part, Receipt, Run, Transaction, Work

_STAGE = "transcript_extraction"
_RECIPE = "transcript.extract:v1"
_MODES = ("transcripts_only", "full")


class _Rejected(ValueError):
    def __init__(self):
        super().__init__("synthetic checkpoint not verified")


def _label(s: object, limit: int) -> bool:
    if type(s) is not str or not s.strip() or len(s) > limit:
        return False
    try:
        return len(s.encode("utf-16-le")) <= 2 * limit
    except UnicodeError:
        return False


def _supported(w: Work) -> bool:
    return (type(w) is Work and w.valid() and w.stage == _STAGE and not w.context
            and w.primary.source_kind == "transcript" and w.primary.ordinal == 0
            and w.primary.start_byte == 0)


def _only_primary(w: Work, evidence: Evidence) -> bool:
    if type(evidence) is not tuple or len(evidence) != 1:
        return False
    item = evidence[0]
    return (type(item) is tuple and len(item) == 2 and type(item[0]) is str and item[0] == "s1"
            and type(item[1]) is Part and item[1].valid() and item[1] == w.primary)


def _spans(w: Work, patch: dict, source: bytes | None = None) -> str:
    """Persist only known, bounded concepts and offsets. Never an arbitrary model string."""
    if type(patch) is not dict or patch.keys() != {"findings"}:
        raise _Rejected()
    findings = patch["findings"]
    if type(findings) is not list or len(findings) > 32:
        raise _Rejected()
    found = set()
    for f in findings:
        if type(f) is not dict or f.keys() != {"kind", "alias", "start_byte", "end_byte"}:
            raise _Rejected()
        kind, alias, lo, hi = (f[k] for k in ("kind", "alias", "start_byte", "end_byte"))
        if not (type(kind) is str and kind in ("action", "decision") and type(alias) is str and alias == "s1"
                and type(lo) is int and type(hi) is int and 0 <= lo < hi <= w.primary.end_byte):
            raise _Rejected()
        if source is not None and ((source[lo] & 0xc0) == 0x80
                or (hi < len(source) and (source[hi] & 0xc0) == 0x80)):
            raise _Rejected()
        span = (lo, hi, kind)
        if span in found:
            raise _Rejected()
        found.add(span)
    return json.dumps([{"kind": k, "alias": "s1", "start_byte": l, "end_byte": h}
                       for l, h, k in sorted(found)], separators=(",", ":"))


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise _Rejected()
    return obj


def validate_synthetic(work: Work, evidence: Evidence, reply: str) -> tuple[dict, list[str]]:
    """Fixture validator for the G runner, not a production extraction recipe."""
    try:
        if not (_supported(work) and _only_primary(work, evidence)
                and type(reply) is str and 0 < len(reply) <= 8192):
            raise _Rejected()
        patch = json.loads(reply, object_pairs_hook=_unique_object)
        _spans(work, patch)
        return patch, []
    except (ValueError, RecursionError):
        return {}, ["invalid synthetic finding"]


def install_synthetic_schema(db: sqlite3.Connection, workspace_id: str) -> None:
    """Explicit one-time provisioning in an isolated fixture database with runs/transcripts."""
    if db.in_transaction or not _label(workspace_id, 512):
        raise _Rejected()
    db.execute("BEGIN IMMEDIATE")
    try:
        db.execute("CREATE TABLE synthetic_ai_workspace (id INTEGER PRIMARY KEY CHECK(id=1), workspace_id TEXT NOT NULL)")
        db.execute("INSERT INTO synthetic_ai_workspace VALUES (1,?)", (workspace_id,))
        db.execute("""
            CREATE TABLE synthetic_ai_unit_results (
                workspace_id TEXT NOT NULL, stage TEXT NOT NULL, unit_id TEXT NOT NULL,
                app_run_id TEXT NOT NULL, claim_gen INTEGER NOT NULL CHECK(claim_gen>0), attempt_id TEXT NOT NULL,
                source_id TEXT NOT NULL, source_revision TEXT NOT NULL, plan_id TEXT NOT NULL, end_byte INTEGER NOT NULL,
                findings_json TEXT NOT NULL,
                PRIMARY KEY(workspace_id, stage, unit_id), UNIQUE(workspace_id, attempt_id)
            ) WITHOUT ROWID""")
        db.execute("COMMIT")
    except BaseException:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise


def _bound(db, workspace):
    if not db.execute("SELECT 1 FROM synthetic_ai_workspace WHERE id=1 AND workspace_id=?", (workspace,)).fetchone():
        raise _Rejected()


def _read(db, workspace, w):
    if not _supported(w):
        return None
    # Match *every* variable work field in the durable row, not just a caller-supplied digest.
    p = w.primary
    row = db.execute("""
        SELECT app_run_id, claim_gen, attempt_id FROM synthetic_ai_unit_results
        WHERE workspace_id=? AND stage=? AND unit_id=? AND source_id=? AND source_revision=? AND plan_id=? AND end_byte=?
        """, (workspace, w.stage, p.unit_id, p.source_id, p.source_revision, p.plan_id, p.end_byte)).fetchone()
    if not row:
        return None
    run_id, gen, attempt_id = row
    if not (_label(run_id, 512) and type(gen) is int and gen > 0 and _label(attempt_id, 2048)):
        raise _Rejected()
    return Receipt(Run(workspace, run_id), gen, attempt_id, w)


class _Tx:
    def __init__(self, db, workspace, now_ms, mode):
        self.db, self.workspace, self.now_ms, self.mode = db, workspace, now_ms, mode
        self.fence = self.work = self.source = self.findings = self.expected = None

    def receipt(self, work: Work) -> Receipt | None:
        return _read(self.db, self.workspace, work)

    def _active(self, lease):
        now = self.now_ms()
        return (type(lease) is Lease and type(lease.run) is Run and lease.run.workspace_id == self.workspace
                and _label(lease.run.app_run_id, 512) and type(lease.claim_generation) is int
                and 0 < lease.claim_generation <= 2**63 - 1 and type(now) is int
                and type(lease.expires_at_ms) is int and 0 < lease.expires_at_ms - now <= 300_000)

    def guarded(self, lease: Lease, work: Work, evidence: Evidence) -> bool:
        if self.fence is not None:
            raise _Rejected()
        if not (self._active(lease) and _supported(work) and _only_primary(work, evidence)):
            return False
        p = work.primary
        row = self.db.execute("""
            SELECT t.raw_markdown FROM runs r, transcripts t
             WHERE r.id=? AND r.state='running' AND r.claim_gen=? AND r.ai_mode=?
               AND t.file_id=? AND t.modified_time=? AND t.status='pending_extraction'
               AND t.extracted_yaml IS NULL AND t.exported_batch_id IS NULL
               AND length(CAST(t.raw_markdown AS BLOB)) BETWEEN 1 AND ?
            """, (lease.run.app_run_id, lease.claim_generation, self.mode, p.source_id, p.source_revision,
                  PART_BYTES)).fetchone()
        if not row or type(row[0]) is not str:
            return False
        manifest = freeze_work(SourceRef(self.workspace, "transcript", p.source_id, p.source_revision), _RECIPE, row[0])
        if len(manifest.units) != 1:
            return False
        unit = manifest.units[0]
        if p != Part("transcript", p.source_id, p.source_revision, manifest.plan_id, unit.unit_id,
                     unit.ordinal, unit.start_byte, unit.end_byte):
            return False
        self.fence, self.work, self.source = lease, work, row[0].encode()
        return True

    def apply(self, work: Work, accepted: dict) -> None:
        if self.fence is None or not _supported(work) or self.work != work or self.findings is not None:
            raise _Rejected()
        self.findings = _spans(work, accepted, self.source)

    def record(self, receipt: Receipt) -> None:
        if not (self.findings is not None and self.expected is None and type(receipt) is Receipt
                and type(receipt.run) is Run and receipt.run == self.fence.run and type(receipt.claim_generation) is int
                and receipt.claim_generation == self.fence.claim_generation and _label(receipt.attempt_id, 2048)
                and _supported(receipt.work) and receipt.work == self.work):
            raise _Rejected()
        self.expected = receipt

    def finish(self) -> None:
        if self.fence is None:
            return  # Read-only or exact duplicate acknowledgement.
        r = self.expected
        if r is None or not self._active(self.fence):
            raise _Rejected()
        p = self.work.primary
        # The effect AND its receipt are fields of one append-only insert. No upsert, partial writes or other ledgers.
        self.db.execute("""
            INSERT INTO synthetic_ai_unit_results
              (workspace_id,stage,unit_id,app_run_id,claim_gen,attempt_id,source_id,source_revision,plan_id,end_byte,findings_json)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (self.workspace, self.work.stage, p.unit_id, r.run.app_run_id, r.claim_generation, r.attempt_id,
             p.source_id, p.source_revision, p.plan_id, p.end_byte, self.findings))


class SyntheticTranscriptCheckpoints:
    """G Checkpoints adapter. Supply a new local SQLite connection per call to the SAME pinned fixture."""
    def __init__(self, workspace_id: str, connect: Callable[[], sqlite3.Connection], now_ms: Callable[[], int],
                 *, mode: str):
        if not _label(workspace_id, 512) or type(mode) is not str or mode not in _MODES:
            raise _Rejected()
        self._workspace, self._connect, self._now_ms, self._mode = workspace_id, connect, now_ms, mode

    def read(self, workspace_id: str, work: Work) -> Receipt | None:
        if workspace_id != self._workspace:
            return None
        with closing(self._connect()) as db:
            db.execute("BEGIN")
            _bound(db, workspace_id)
            return _read(db, workspace_id, work)

    def atomic(self, workspace_id: str, edit: Callable[[Transaction], None]) -> None:
        if workspace_id != self._workspace:
            raise _Rejected()
        with closing(self._connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            _bound(db, workspace_id)
            tx = _Tx(db, workspace_id, self._now_ms, self._mode)
            edit(tx)
            tx.finish()
            db.execute("COMMIT")
            # On exception, close discards any uncommitted transaction. Only G's new, independently
            # opened receipt read can settle an ambiguous acknowledgement. Never call edit/execute again here.
