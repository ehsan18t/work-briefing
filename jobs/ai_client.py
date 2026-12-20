"""Offline hosted-AI runner boundary. Not a provider client and not wired to refresh.

Injected worker methods are pinned to ONE trusted Worker, without redirects, implicit
retries or a legacy fallback. They handle verified job evidence internally. The
runner sends only manifest references. Worker-side authorization, attempt journaling,
cross-job holds and reconciliation against independent durable receipts are mandatory.
"""
from __future__ import annotations

import re
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass, field
from typing import Protocol

from core.ai_work_units import PART_BYTES

STAGES = ("transcript_extraction", "task_note_extraction", "evidence_review")
_MAX_SOURCE = 1024 * 1024
_MAX_REPLY = 1024 * 1024
_LEASE_MS = 5 * 60_000


def _label(value: object, limit: int = 512) -> bool:
    if type(value) is not str or not 0 < len(value) <= limit or not value.strip():
        return False
    try:
        return len(value.encode("utf-16-le")) <= limit * 2
    except UnicodeError:
        return False


@dataclass(frozen=True, slots=True)
class Part:
    """Wire names match worker/src/ai_inputs.ts and the shared v1 work fixture."""
    source_kind: str
    source_id: str
    source_revision: str
    plan_id: str
    unit_id: str
    ordinal: int
    start_byte: int
    end_byte: int

    def valid(self) -> bool:
        return (all(_label(x) for x in (self.source_kind, self.source_id, self.source_revision))
                and all(type(x) is str and re.fullmatch("[0-9a-f]{64}", x) for x in (self.plan_id, self.unit_id))
                and all(type(x) is int for x in (self.ordinal, self.start_byte, self.end_byte))
                and 0 <= self.ordinal < _MAX_SOURCE and 0 <= self.start_byte < self.end_byte <= _MAX_SOURCE
                and self.end_byte - self.start_byte <= PART_BYTES)


@dataclass(frozen=True, slots=True)
class Work:
    stage: str
    primary: Part
    context: tuple[Part, ...] = ()

    def valid(self) -> bool:
        if type(self.stage) is not str or self.stage not in STAGES or type(self.context) is not tuple or len(self.context) > 8:
            return False
        sources = {}
        parts = set()
        for p in (self.primary, *self.context):
            if type(p) is not Part or not p.valid():
                return False
            source = (p.source_kind, p.source_id)
            revision = (p.source_revision, p.plan_id)
            key = (source, p.ordinal)
            if sources.setdefault(source, revision) != revision or key in parts:
                return False
            parts.add(key)
        return True

    def request(self) -> dict:
        """No raw text, provider, task-supplied endpoints, auth headers or model overrides."""
        return {"stage": self.stage, "primary": asdict(self.primary), "context": [asdict(p) for p in self.context]}


@dataclass(frozen=True, slots=True)
class Run:
    workspace_id: str
    app_run_id: str


@dataclass(frozen=True, slots=True)
class Lease:
    """Public fence, not a bearer capability. Worker verifies signed evidence itself."""
    run: Run
    claim_generation: int
    expires_at_ms: int


@dataclass(frozen=True, slots=True)
class Receipt:
    run: Run
    claim_generation: int
    attempt_id: str
    work: Work


# Worker-assigned aliases are not necessarily sequential after optional context is omitted.
Evidence = tuple[tuple[str, Part], ...]


def _effective(work: Work, evidence: Evidence) -> bool:
    if type(evidence) is not tuple or not 1 <= len(evidence) <= 1 + len(work.context):
        return False
    if any(type(row) is not tuple or len(row) != 2 or type(row[0]) is not str
           or type(row[1]) is not Part or not row[1].valid() for row in evidence):
        return False
    if evidence[0] != ("s1", work.primary):
        return False
    optional = evidence[1:]
    return (all(re.fullmatch("c[1-8]", alias) and p in work.context for alias, p in optional)
            and len({a for a, _ in optional}) == len(optional) and len({p for _, p in optional}) == len(optional))


@dataclass(frozen=True, slots=True)
class Accepted:
    """Construct only from a verified Worker envelope bound to this exact rpc."""
    receipt: Receipt
    evidence: Evidence
    reply: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class Completed:
    """No-send path. Attest the exact original attempt, not just a bare success."""
    receipt: Receipt


class Worker(Protocol):
    """The facade verifies response identity and schema before constructing these DTOs.
    execute owns routing (including a definitively classified 503), cap, grant,
    source verification and durable holds. Completed means F independently checked
    this exact unit's durable receipt; a status code alone can never mean complete.
    A transport failure after possible send must NOT translate into a new attempt.
    reconcile does not generate. Its Completed receipt must come from the
    authoritative receipt read used to settle the attempt, never from echoing
    the request or translating a bare success code.
    """
    def claim(self, run: Run) -> Lease | None: ...
    def execute(self, lease: Lease, request: dict) -> Accepted | Completed | str: ...
    def reconcile(self, lease: Lease, receipt: Receipt) -> Completed | str: ...


class Transaction(Protocol):
    def receipt(self, work: Work) -> Receipt | None: ...
    def guarded(self, lease: Lease, work: Work, evidence: Evidence) -> bool:
        """Check active app claim, cancel/supersession, expected current revisions,
        aliases and applicable work/part ordering INSIDE the write transaction."""
        ...
    def apply(self, work: Work, accepted: dict) -> None: ...
    def record(self, receipt: Receipt) -> None: ...


class Checkpoints(Protocol):
    """One workspace database, strongly consistent. atomic serializes competing
    app writes; patch + unique attempt/work receipt commit together or both roll back.
    An acknowledgement can be lost *after* commit. No control-store spending authority.
    """
    def atomic(self, workspace_id: str, edit: Callable[[Transaction], None]) -> None: ...
    def read(self, workspace_id: str, work: Work) -> Receipt | None: ...


# Stage-specific closure wraps existing validators, e.g. core.extract.parse_reply/check.
# Validate exclusively against the effective evidence, not all requested optional refs.
# Return (validated entries, errors) and never treat partially valid output as a success.
Validator = Callable[[Work, Evidence, str], tuple[dict, list[str]]]


@dataclass(frozen=True, slots=True)
class Report:
    completed: int
    status: str  # idle, complete, pending, held, invalid


def _active(lease: Lease, run: Run, now: int) -> bool:
    return (type(lease) is Lease and type(lease.run) is Run and lease.run == run
            and type(lease.claim_generation) is int and lease.claim_generation > 0
            and type(now) is int and type(lease.expires_at_ms) is int
            and 0 < lease.expires_at_ms - now <= _LEASE_MS)


def _receipt_matches(receipt: Receipt, run: Run, work: Work, *, generation: int | None = None) -> bool:
    # Never trust Python's bool/int equality or a loosely parsed nested object.
    return (type(receipt) is Receipt and type(receipt.run) is Run and _label(receipt.run.app_run_id)
            and receipt.run.workspace_id == run.workspace_id
            and type(receipt.claim_generation) is int and receipt.claim_generation > 0
            and (generation is None or (receipt.run == run and receipt.claim_generation == generation))
            and type(receipt.work) is Work and receipt.work.valid() and receipt.work == work
            and _label(receipt.attempt_id, 2048))


class _Conflict(Exception):
    pass


def _checkpoint(lease, work, response, validate, db, now_ms):
    expected = response.receipt
    if not (_receipt_matches(expected, lease.run, work, generation=lease.claim_generation)
            and _effective(work, response.evidence) and type(response.reply) is str
            and 0 < len(response.reply) <= _MAX_REPLY
            and len(response.reply.encode("utf-8")) <= _MAX_REPLY):
        return False
    value = validate(work, response.evidence, response.reply)
    if type(value) is not tuple or len(value) != 2:
        return False
    patch, errors = value
    if type(patch) is not dict or type(errors) is not list or errors:
        return False

    def write(tx):
        existing = tx.receipt(work)
        if existing is not None:
            if _receipt_matches(existing, lease.run, work, generation=lease.claim_generation) and existing == expected:
                return
            raise _Conflict()
        if not _active(lease, lease.run, now_ms()) or tx.guarded(lease, work, response.evidence) is not True:
            raise _Conflict()
        tx.apply(work, patch)
        tx.record(expected)

    try:
        db.atomic(lease.run.workspace_id, write)
    except _Conflict:
        return False
    except Exception:
        pass  # Ambiguous write acknowledgement. Never regenerate or reapply here.
    durable = db.read(lease.run.workspace_id, work)
    return (_receipt_matches(durable, lease.run, work, generation=lease.claim_generation)
            and durable == expected)


def run_hosted_ai(run: Run, mode: str, pending: tuple[Work, ...], *, worker: Worker,
                  checkpoints: Checkpoints, validators: Mapping[str, Validator],
                  now_ms: Callable[[], int]) -> Report:
    """Process the already collected, durably filtered pending manifest in order.
    A hold stops the batch. Returning pending/held never authorizes provider replay.
    No raw model output, validator errors, bearer tokens or payloads enter reports/logs.
    """
    completed = 0
    try:
        if mode == "sources_only":
            return Report(0, "idle")
        if mode not in ("transcripts_only", "full") or type(pending) is not tuple or type(run) is not Run:
            return Report(0, "invalid")
        if not _label(run.workspace_id) or not _label(run.app_run_id):
            return Report(0, "invalid")
        if any(type(w) is not Work or not w.valid() for w in pending):
            return Report(0, "invalid")
        units = tuple(w for w in pending if mode == "full" or w.stage == "transcript_extraction")
        if not units:
            return Report(0, "idle")
        if (len({(w.stage, w.primary.unit_id) for w in units}) != len(units)
                or any(not callable(validators.get(w.stage)) for w in units)):
            return Report(0, "invalid")
        lease = worker.claim(run)
        if lease is None or not _active(lease, run, now_ms()):
            return Report(0, "pending")
        for work in units:
            if not _active(lease, run, now_ms()):
                return Report(completed, "pending")
            result = worker.execute(lease, work.request())
            if type(result) is Completed:
                # Worker attests its durable attempt tombstone; require compatible
                # remote receipt too, possibly from a previously authorized run.
                durable = checkpoints.read(run.workspace_id, work)
                if not (_receipt_matches(result.receipt, run, work) and _receipt_matches(durable, run, work)
                        and durable == result.receipt):
                    return Report(completed, "held")
            elif type(result) is Accepted:
                if not _checkpoint(lease, work, result, validators[work.stage], checkpoints, now_ms):
                    return Report(completed, "held")
                ack = worker.reconcile(lease, result.receipt)
                if (type(ack) is not Completed
                        or not _receipt_matches(ack.receipt, run, work, generation=lease.claim_generation)
                        or ack.receipt != result.receipt):
                    return Report(completed, "held")
            else:
                return Report(completed, "pending" if type(result) is str and result == "pending" else "held")
            completed += 1
        return Report(completed, "complete")
    except Exception:
        return Report(completed, "held")  # Exceptions can contain prompts, keys and user content.
