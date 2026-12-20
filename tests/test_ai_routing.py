import threading
from unittest.mock import patch
import unittest
from dataclasses import replace

from core.ai_routing import (
    Caps, Ledger, Outcome, Route, Unit, route_units,
)


class Clock:
    now = 1000

    def __call__(self):
        return self.now


class Store:
    """An atomic control store that outlives each invocation."""
    def __init__(self, *routes):
        self.data = Ledger({r.id: r for r in routes})
        self.lock = threading.Lock()

    def atomic(self, edit):
        with self.lock:
            return edit(self.data)


class Checkpoints:
    def __init__(self):
        self.rows = {}
        self.crash = None

    def has(self, unit):
        return unit in self.rows

    def put(self, unit, artifact):
        if self.crash == "before-write":
            raise OSError("unavailable")
        self.rows.setdefault(unit, artifact)
        if self.crash == "after-write":
            raise OSError("acknowledgement lost")


class Upstream:
    def __init__(self, *outcomes):
        self.outcomes = list(outcomes)
        self.calls = []

    def __call__(self, route, unit):
        self.calls.append((route.id, unit))
        value = self.outcomes.pop(0)
        if isinstance(value, BaseException):
            raise value
        return value


def route(name, provider="alt", **kw):
    return replace(Route(name, provider, enabled=True, pool_approved=True,
                         scope=frozenset({"notes", "mail"}), terms_ok=True,
                         compatible=True, billable=False, context_tokens=30), **kw)


A = Unit("ws", "extract", (("source", "r1"), ("context", "c1")),
         "recipe-v1", (0, 7))
B = replace(A, part=(7, 12))
SCOPE = frozenset({"mail", "notes"})
OK = Outcome("accepted", artifact="validated-id")
FAIL = Outcome("rejected")


class RoutingTest(unittest.TestCase):
    def setUp(self):
        self.net = patch('socket.socket', side_effect=AssertionError('network forbidden'))
        self.addCleanup(self.net.stop)
        self.net.start()
        self.cp = Checkpoints()
        self.clock = Clock()
        self.store = Store(route("o2", "opencode"), route("g", "gemini"),
                           route("o1", "opencode"))

    def run_route(self, sender, order=("o2", "g", "o1"), units=(A,), **kw):
        args = dict(scope_for=lambda u: SCOPE, estimate_for=lambda u: 10,
                    caps=Caps("grant-1", 5, 100, 2000))
        args.update(kw)
        return route_units(units, order, self.store, self.cp, self.clock, sender, **args)

    def test_order_duplicate_provider_and_no_gemini_prerequisite(self):
        up = Upstream(FAIL, OK)
        del self.store.data.routes["g"]
        self.assertEqual(self.run_route(up, ("o1", "o2")), ["complete"])
        self.assertEqual(up.calls, [("o1", A), ("o2", A)])
        self.assertEqual(self.store.data.attempts[A], 2)

    def test_empty_source_only_and_unassigned(self):
        up = Upstream()
        self.assertEqual(self.run_route(up, units=()), [])
        self.assertEqual(self.run_route(up, source_only=True), ["pending"])
        self.assertEqual(self.run_route(up, order=()), ["pending"])
        self.assertFalse(up.calls)
        self.assertFalse(self.store.data.attempts)

    def test_missing_disabled_terms_scope_incompatible_size_and_paid_skips(self):
        bad = [route("off", enabled=False), route("terms", terms_ok=False),
               route("pool", pool_approved=False), route("small", context_tokens=9),
               route("scope", scope=frozenset({"notes"})), route("proto", compatible=False),
               route("paid", billable=True), route("unknown", billable=None),
               route("bad-approval", pool_approved="false"), route("bad-scope", scope="mail")]
        self.store = Store(*bad, route("valid"))
        up = Upstream(OK)
        self.assertEqual(self.run_route(up, ("missing", *(r.id for r in bad), "valid")),
                         ["complete"])
        self.assertEqual(up.calls, [("valid", A)])
        self.assertEqual(self.run_route(up, ("valid",), (B,), scope_for=lambda u: None),
                         ["pending"])

    def test_paid_requires_upper_bound_and_enforces_cap_atomically(self):
        self.store = Store(route("p", billable=True, budget=5, cost_bound=3))
        up = Upstream(OK)
        self.assertEqual(self.run_route(up, ("p",), (A, B)), ["complete", "pending"])
        self.assertEqual(up.calls, [("p", A)])
        self.assertEqual(self.store.data.spent_bound[("ws", "p")], 3)
        for missing in ({"cost_bound": None}, {"budget": None}):
            self.store = Store(route("p", billable=True, **missing))
            self.assertEqual(self.run_route(up, ("p",), (B,)), ["pending"])

    def test_first_gemini_503_and_cooldown_persist_and_expire(self):
        up = Upstream(Outcome("unavailable", retry_after=1200), OK, OK, OK)
        self.assertEqual(self.run_route(up, ("g", "o1")), ["complete"])
        self.assertEqual(self.store.data.attempts[A], 2)
        self.assertEqual(self.store.data.cool_until[("ws", "g")], 2200)
        self.assertEqual(self.run_route(up, ("g", "o1"), (A, B)), ["complete", "complete"])
        self.clock.now = 2200
        self.run_route(up, ("g",), (replace(B, recipe="v2"),), caps=Caps("grant-1", 5, 100, 4000))
        self.assertEqual([i for i, _ in up.calls], ["g", "o1", "o1", "g"])

    def test_unsent_releases_caps_but_sent_failure_does_not(self):
        up = Upstream(Outcome("not_sent"), FAIL)
        self.assertEqual(self.run_route(up, caps=Caps("grant-1", 1, 10, 1100)), ["pending"])
        self.assertEqual([i for i, _ in up.calls], ["o2", "g"])
        self.assertEqual(self.store.data.attempts[A], 1)
        self.assertEqual(self.store.data.token_bound[A], 10)
        self.assertEqual(self.run_route(up, caps=Caps("grant-1", 1, 100, 1100)), ["pending"])
        self.assertFalse(self.cp.has(A))

    def test_deadline_or_token_cap_prevents_send(self):
        for cap in (Caps("grant-1", 1, 9, 1200), Caps("grant-1", 1, 10, 1000)):
            self.assertEqual(self.run_route(Upstream(), caps=cap), ["pending"])

    def test_uncertain_crash_and_policy_refusal_never_fall_through_on_resume(self):
        for response in (Outcome("uncertain"), TimeoutError(), Outcome("blocked")):
            with self.subTest(response=response):
                self.store = Store(route("a"), route("b"))
                up = Upstream(response)
                self.assertEqual(self.run_route(up, ("a", "b")), ["held"])
                self.assertEqual(self.run_route(up, ("b", "a")), ["held"])
                self.assertEqual(len(up.calls), 1)
                self.assertFalse(self.cp.has(A))

    def test_lost_response_or_crash_after_checkpoint(self):
        for crash, expected in (("before-write", "held"), ("after-write", "complete")):
            with self.subTest(crash=crash):
                self.setUp()
                self.cp.crash = crash
                up = Upstream(OK)
                self.run_route(up)
                self.cp.crash = None
                self.assertEqual(self.run_route(up, ("g", "o2")), [expected])
                self.assertEqual(len(up.calls), 1)

    def test_pending_and_completed_parts_survive_new_order_and_source_changes(self):
        up = Upstream(OK, FAIL, OK)
        self.assertEqual(self.run_route(up, ("o2",), (A, B)), ["complete", "pending"])
        new = replace(A, sources=(("source", "r2"), ("context", "c1")))
        self.assertNotEqual(new, A)
        self.assertEqual(self.run_route(up, ("g",), (A, B)), ["complete", "complete"])
        self.assertEqual(up.calls, [("o2", A), ("o2", B), ("g", B)])

    def test_inflight_reservation_blocks_concurrent_reentry(self):
        def sender(r, unit):
            self.assertEqual(self.run_route(Upstream(), ("g",)), ["held"])
            return OK
        self.assertEqual(self.run_route(sender), ["complete"])

    def test_same_credential_aliases_keep_independent_connection_state(self):
        self.store = Store(route("personal", "gemini"), route("backup", "gemini"))
        # These aliases resolve to the same fake credential outside the ledger.
        credentials = dict.fromkeys(("personal", "backup"), object())
        keys = []
        fake = Upstream(Outcome("unavailable"), OK, OK)
        def send(r, unit):
            keys.append(credentials[r.id])
            return fake(r, unit)
        self.assertEqual(self.run_route(send, ("personal", "backup")), ["complete"])
        self.assertEqual(self.store.data.cool_until, {("ws", "personal"): 1900})
        self.assertEqual(self.run_route(send, ("personal", "backup"), (B,)), ["complete"])
        self.assertEqual([i for i, _ in fake.calls], ["personal", "backup", "backup"])
        self.assertTrue(all(key is keys[0] for key in keys))
        self.assertEqual(self.store.data.sent[A], 2)

    def test_process_death_after_send_or_validation_preserves_hold(self):
        class ProcessLost(BaseException):
            pass

        def send(r, unit):
            raise ProcessLost()
        with self.assertRaises(ProcessLost):
            self.run_route(send)
        self.assertEqual(self.store.data.held[A], ("o2", 1, "reserved"))
        self.assertEqual(self.run_route(Upstream(), ("g",)), ["held"])
        self.assertEqual(self.store.data.attempts[A], 1)
        self.assertNotIn(A, self.store.data.sent)

        up = Upstream(Outcome("accepted"))
        self.assertEqual(self.run_route(up, units=(B,)), ["held"])
        self.assertEqual(self.store.data.held[B], ("o2", 2, "accepted"))
        self.assertEqual(self.run_route(up, ("g",), (B,)), ["held"])
        self.assertFalse(self.cp.has(B))

    def test_confirmed_rejection_does_not_allow_one_more_send_after_revocation(self):
        def send(r, unit):
            self.assertEqual(r.id, "o2")
            self.store.data.routes["o1"] = route("o1", pool_approved=False)
            self.clock.now = 1500
            return FAIL
        self.assertEqual(self.run_route(send, ("o2", "o1")), ["pending"])
        self.assertEqual(self.store.data.sent[A], 1)

    def test_grant_cap_shared_by_units_across_restart_not_by_route(self):
        limits = Caps("same-grant", 1, 10, 2000)
        up = Upstream(OK)
        self.assertEqual(self.run_route(up, ("g",), (A,), caps=limits), ["complete"])
        self.assertEqual(self.run_route(up, ("o2",), (B,), caps=limits), ["pending"])
        self.assertEqual(self.store.data.grant_attempts[("ws", "same-grant")], 1)
        self.assertEqual(self.store.data.grant_tokens[("ws", "same-grant")], 10)
        self.assertEqual(up.calls, [("g", A)])

    def test_repeat_same_route_receives_distinct_never_reused_attempt_ids(self):
        up = Upstream(Outcome("not_sent"), FAIL, OK)
        for expected in ("pending", "pending", "complete"):
            self.assertEqual(self.run_route(up, ("o1",)), [expected])
        self.assertEqual([(a, kind) for _, _, a, kind in self.store.data.journal],
                         [(1, "reserved"), (1, "not_sent"), (2, "reserved"),
                          (2, "rejected"), (3, "reserved"), (3, "accepted"),
                          (3, "checkpointed")])

    def test_stale_initial_receipt_cannot_send_after_rival_commits(self):
        original = self.cp.has
        up = Upstream(OK)
        lookups = []
        def stale_lookup(unit):
            looked_up = original(unit)
            lookups.append(unit)
            self.cp.has = original
            self.assertEqual(self.run_route(up, ("g",)), ["complete"])
            return looked_up
        self.cp.has = stale_lookup
        self.assertEqual(self.run_route(up, ("o1",)), ["complete"])
        self.assertEqual(up.calls, [("g", A)])
        self.assertEqual(self.store.data.attempts[A], 1)
        self.assertEqual(len(self.store.data.journal), 3)

    def test_uncertain_reservation_retains_grant_capacity_across_restart(self):
        cap = Caps("limited", 1, 10, 2000)
        up = Upstream(TimeoutError())
        self.assertEqual(self.run_route(up, ("g",), (A,), caps=cap), ["held"])
        self.assertEqual(self.run_route(up, ("o1",), (B,), caps=cap), ["pending"])
        self.assertEqual(self.run_route(up, ("o1",), (A,), caps=cap), ["held"])
        self.assertEqual(len(up.calls), 1)
        self.assertEqual(self.store.data.grant_attempts[("ws", "limited")], 1)
        self.assertEqual(self.store.data.grant_tokens[("ws", "limited")], 10)
        self.assertNotIn(A, self.store.data.sent)

    def test_control_tombstone_without_durable_receipt_fails_closed(self):
        up = Upstream(OK)
        self.assertEqual(self.run_route(up), ["complete"])
        self.cp.rows.clear()
        self.assertEqual(self.run_route(up, ("g",)), ["held"])
        self.assertEqual(len(up.calls), 1)

    def test_new_grant_can_resume_definitive_failure_but_not_uncertainty(self):
        first, second = (Caps(g, 1, 10, 2000) for g in ("one", "two"))
        up = Upstream(FAIL, OK)
        self.assertEqual(self.run_route(up, ("g",), caps=first), ["pending"])
        self.assertEqual(self.run_route(up, ("o2",), caps=second), ["complete"])
        self.assertEqual(self.store.data.attempts[A], 2)
        up = Upstream(TimeoutError())
        third, fourth = (Caps(g, 1, 10, 2000) for g in ("three", "four"))
        self.assertEqual(self.run_route(up, ("g",), (B,), caps=third), ["held"])
        self.assertEqual(self.run_route(up, ("o2",), (B,), caps=fourth), ["held"])
        self.assertEqual(len(up.calls), 1)
