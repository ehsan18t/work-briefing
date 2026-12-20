"""Offline contract for one explicitly selected, ordered AI preset.

No I/O, credentials, default routes, retries or implicit model selection. The
integrator supplies trusted unit metadata, a frozen selection, an atomic durable
control store, guarded remote checkpoints and a single-shot transport. This
module alone does not authorize hosted inference.
"""
from dataclasses import dataclass, field
from math import isfinite


@dataclass(frozen=True)
class Unit:
    workspace: str
    stage: str
    sources: tuple   # ordered (source/context identity, committed revision)
    recipe: str
    part: tuple      # frozen half-open range, independent of route and run


@dataclass(frozen=True)
class Route:
    """One exact connection revision. No keys or customer content in this record."""
    id: str
    provider: str
    enabled: bool = False
    pool_approved: bool = False
    scope: frozenset = frozenset()
    terms_ok: bool = False
    compatible: bool = False
    billable: bool | None = None
    context_tokens: int = 0
    budget: int | None = None      # approved connection budget, integer money units
    cost_bound: int | None = None  # worst-case cost of this invocation in same units


@dataclass(frozen=True)
class Caps:
    grant: str   # pinned grant/budget identity; never part of logical Unit
    attempts: int
    tokens: int  # conservative combined input + maximum output estimate
    deadline: float  # absolute UTC time, not a process-local clock


@dataclass(frozen=True)
class Outcome:
    """Only 'not_sent' certifies zero delivery. 'rejected' is a definitive,
    fallback-safe sent failure; 'unavailable' is such a confirmed upstream 503.
    'blocked' includes content/terms refusal. Ambiguous responses are 'uncertain'.
    'accepted' requires a validated artifact suitable for guarded checkpointing.
    """
    kind: str
    retry_after: int = 0
    artifact: object = None


@dataclass
class Ledger:
    """State projected by the store for this frozen, workspace-scoped grant.

    routes must contain only still-authorized pinned revisions for its selection.
    Caps, holds and cooldowns must be read/written over durable shared records,
    not reset for a new process or a new route order. An atomic edit commits in
    full or rolls back and must complete before leaving the transaction.
    """
    routes: dict
    sequence: int = 0  # durable monotonic attempt ID, never reused
    complete: set = field(default_factory=set)  # tombstone only after guarded remote put
    grant_attempts: dict = field(default_factory=dict)
    grant_tokens: dict = field(default_factory=dict)
    held: dict = field(default_factory=dict)
    attempts: dict = field(default_factory=dict)     # reservations net of proven-unsent
    sent: dict = field(default_factory=dict)         # delivery positively acknowledged
    token_bound: dict = field(default_factory=dict)  # reserved upper bound, NOT actual usage
    spent_bound: dict = field(default_factory=dict)  # upper bound, NOT actual spend
    cool_until: dict = field(default_factory=dict)
    journal: list = field(default_factory=list)      # IDs, states only


def _natural(n):
    return type(n) is int and n >= 0


def _reserve(db, unit, ident, scope, estimate, caps, now):
    if unit in db.complete:
        return "complete", None, None
    if unit in db.held:
        return "held", None, None
    route = db.routes.get(ident)
    key = (unit.workspace, ident)
    if (route is None or route.id != ident or route.enabled is not True
            or route.pool_approved is not True or route.compatible is not True
            or route.terms_ok is not True or not isinstance(route.scope, frozenset)
            or not isinstance(scope, frozenset) or not scope or not scope <= route.scope or not _natural(estimate)
            or estimate == 0 or not _natural(route.context_tokens)
            or route.context_tokens < estimate or route.billable is None
            or now < db.cool_until.get(key, 0)):
        return "skip", None, None
    grant = (unit.workspace, caps.grant)
    if (not caps.grant or not _natural(caps.attempts) or not _natural(caps.tokens)
            or not isfinite(caps.deadline) or not isfinite(now) or now >= caps.deadline
            or db.grant_attempts.get(grant, 0) >= caps.attempts
            or db.grant_tokens.get(grant, 0) + estimate > caps.tokens):
        return "skip", None, None
    if route.billable is True:
        if (not _natural(route.budget) or not _natural(route.cost_bound)
                or route.cost_bound == 0
                or db.spent_bound.get(key, 0) + route.cost_bound > route.budget):
            return "skip", None, None
    elif route.billable is not False:
        return "skip", None, None
    cost = route.cost_bound if route.billable else 0
    db.sequence += 1
    attempt = db.sequence
    db.held[unit] = (ident, attempt, "reserved")
    db.grant_attempts[grant] = db.grant_attempts.get(grant, 0) + 1
    db.grant_tokens[grant] = db.grant_tokens.get(grant, 0) + estimate
    db.attempts[unit] = db.attempts.get(unit, 0) + 1
    db.token_bound[unit] = db.token_bound.get(unit, 0) + estimate
    db.spent_bound[key] = db.spent_bound.get(key, 0) + cost
    db.journal.append((unit, ident, attempt, "reserved"))
    return "reserved", route, attempt


def _settle(db, unit, route, attempt, grant_id, estimate, result, now):
    key = (unit.workspace, route.id)
    if db.held.get(unit) != (route.id, attempt, "reserved"):
        raise RuntimeError("reservation changed")
    kind = result.kind if isinstance(result, Outcome) else "uncertain"
    if kind not in ("not_sent", "rejected", "unavailable", "blocked", "accepted"):
        kind = "uncertain"
    db.journal.append((unit, route.id, attempt, kind))
    if kind == "not_sent":
        grant = (unit.workspace, grant_id)
        db.grant_attempts[grant] -= 1
        db.grant_tokens[grant] -= estimate
        db.attempts[unit] -= 1
        db.token_bound[unit] -= estimate
        db.spent_bound[key] -= route.cost_bound if route.billable else 0
    elif kind != "uncertain":
        db.sent[unit] = db.sent.get(unit, 0) + 1
    if kind == "unavailable" and route.provider == "gemini":
        delay = result.retry_after if _natural(result.retry_after) else 0
        db.cool_until[key] = max(db.cool_until.get(key, 0), now + max(900, delay))
    if kind in ("uncertain", "blocked", "accepted"):
        db.held[unit] = (route.id, attempt, kind)
        return "checkpoint" if kind == "accepted" else "held"
    del db.held[unit]
    return "next"


def _complete(db, unit, route, attempt):
    if db.held.get(unit) != (route.id, attempt, "accepted"):
        raise RuntimeError("reservation changed")
    del db.held[unit]
    db.complete.add(unit)
    db.journal.append((unit, route.id, attempt, "checkpointed"))


def _one(unit, order, store, checkpoints, clock, send, scope, estimate, caps):
    for ident in order:
        action, route, attempt = store.atomic(
            lambda db: _reserve(db, unit, ident, scope, estimate, caps, clock()))
        if action == "complete":
            # A stale initial receipt read is safe to recheck on this NO-send
            # branch. A missing remote receipt despite a tombstone is a conflict.
            return "complete" if checkpoints.has(unit) else "held"
        if action == "held":
            return "held"
        if action == "skip":
            continue
        # The reservation is the last grant check before the transport. A durable
        # completion tombstone closes the stale initial-receipt race in _reserve.
        try:
            result = send(route, unit)
        except Exception:
            result = Outcome("uncertain")
        action = store.atomic(lambda db: _settle(db, unit, route, attempt, caps.grant,
                                                  estimate, result, clock()))
        if action == "held":
            return "held"
        if action == "checkpoint":
            if result.artifact is None:
                return "held"
            try:
                checkpoints.put(unit, result.artifact)
            except Exception:
                return "held"  # never fall through after an ambiguous remote write
            store.atomic(lambda db: _complete(db, unit, route, attempt))
            return "complete"
    return "pending"


def route_units(units, order, store, checkpoints, clock, send, *, scope_for,
                estimate_for, caps, source_only=False):
    """Return complete/pending/held per unit; perform no provider discovery.

    Callers must resolve data classes for ALL sources and context; pass None if
    unknown. Store.atomic executes synchronously. Checkpoints.has is strongly
    consistent and .put validates, guards and durably upserts by Unit before
    returning. Implementations must not store prompts, completions or raw errors
    in the control ledger. An abandoned reservation is never cleared by timeout.
    """
    selected = tuple(order)
    results = []
    blocked = False
    for unit in units:
        if checkpoints.has(unit):
            status = "complete"
        elif source_only or not selected or blocked:
            status = "pending"
        else:
            status = _one(unit, selected, store, checkpoints, clock, send,
                          scope_for(unit), estimate_for(unit), caps)
        results.append(status)
        blocked |= status == "held"
    return results
