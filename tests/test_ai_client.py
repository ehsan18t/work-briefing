"""Runner contract, using fake Worker/clock, in-memory transaction and synthetic content."""
import dataclasses
import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from core.ai_work_units import SourceRef, freeze_work
from jobs.ai_client import Accepted, Completed, Lease, Part, Receipt, Report, Run, Work, run_hosted_ai

RUN = Run("w-é", "run-10")
REPLY = '{"private":"synthetic private provider reply"}'


def make_work(stage="transcript_extraction", source_id="s", text="a" * 12000):
    source = SourceRef(RUN.workspace_id, "transcript", source_id, "revision-1")
    recipe = {"transcript_extraction": "transcript.extract:v1", "task_note_extraction": "task-note.extract:v1"}[stage]
    plan = freeze_work(source, recipe, text)
    return tuple(Work(stage, Part(source.source_kind, source.source_id, source.source_revision,
                                  plan.plan_id, p.unit_id, p.ordinal, p.start_byte, p.end_byte))
                 for p in plan.units)


class DB:
    def __init__(self):
        self.receipts = {}
        self.applied = []
        self.current = True
        self.claim = 9
        self.active = True
        self.lose_ack = False
        self.write_fault = False
        self.read_filter = lambda receipt: receipt
        self.events = []

    def read(self, workspace, work):
        return self.read_filter(self.receipts.get((workspace, work)))

    def atomic(self, workspace, edit):
        receipts, applied = self.receipts.copy(), self.applied.copy()
        db = self

        class Tx:
            def receipt(self, work):
                return receipts.get((workspace, work))

            def guarded(self, lease, work, evidence):
                db.events.append("guard")
                return db.current and db.claim == lease.claim_generation and db.active

            def apply(self, work, accepted):
                applied.append((work, accepted))

            def record(self, receipt):
                db.events.append("record")
                if db.write_fault:
                    raise OSError(REPLY)
                receipts[(workspace, receipt.work)] = receipt

        edit(Tx())
        self.receipts, self.applied = receipts, applied
        if self.lose_ack:
            raise TimeoutError(REPLY)


class FakeWorker:
    """Fake authoritative journal survives replacing the runner. No actual transport."""
    def __init__(self, db, units):
        self.db = db
        self.units = {w.primary.unit_id: w for w in units}
        self.lease = Lease(RUN, 9, 12_000)
        self.claims = 0
        self.requests = []
        self.sends = []
        self.fallback_on_503 = False
        self.held = {}
        self.drop_after_send = False
        self.edit_response = lambda x: x
        self.edit_ack = lambda r: r

    def claim(self, run):
        self.claims += 1
        return self.lease

    def execute(self, lease, request):
        self.requests.append(request)
        work = self.units[request["primary"]["unit_id"]]
        self.db.events.append("execute")
        held = self.held.get(work)
        if held is not None:
            if self.db.read(lease.run.workspace_id, work) == held:
                return self.edit_response(Completed(held))
            return "held"
        if self.fallback_on_503:
            self.sends.append("gemini:classified-503")
        self.sends.append("configured:200")
        receipt = Receipt(lease.run, lease.claim_generation, f"attempt-{len(self.sends)}", work)
        self.held[work] = receipt
        if self.drop_after_send:
            raise TimeoutError(REPLY)
        return self.edit_response(Accepted(receipt, (("s1", work.primary),), REPLY))

    def reconcile(self, lease, receipt):
        self.db.events.append("reconcile")
        durable = self.db.read(lease.run.workspace_id, receipt.work)
        if durable != receipt:
            return "held"
        return self.edit_ack(Completed(durable))


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.units = make_work()
        self.db = DB()
        self.worker = FakeWorker(self.db, self.units)
        self.now = 1000
        self.validator = lambda work, evidence, reply: ({"entries": [json.loads(reply)["private"]]}, [])
        blocker = patch("socket.socket.connect", side_effect=AssertionError("unexpected network"))
        blocker.start()
        self.addCleanup(blocker.stop)

    def run_units(self, units=None, mode="full", validators=None):
        return run_hosted_ai(RUN, mode, self.units if units is None else units,
                             worker=self.worker, checkpoints=self.db, now_ms=lambda: self.now,
                             validators={w.stage: self.validator for w in self.units} if validators is None else validators)

    def test_source_only_empty_and_stage_filtered_do_not_open_lease(self):
        self.assertEqual(self.run_units(mode="sources_only"), Report(0, "idle"))
        self.assertEqual(self.run_units(()), Report(0, "idle"))
        self.assertEqual(self.run_units(make_work("task_note_extraction"), "transcripts_only"), Report(0, "idle"))
        self.assertEqual((self.worker.claims, self.worker.requests, self.worker.sends), (0, [], []))

    def test_shared_wire_fixture_no_prompt_or_provider(self):
        fixture = json.loads((Path(__file__).parent / "fixtures/ai/work_units.json").read_text())
        case = next(x for x in fixture["cases"] if x["name"] == "unicode")
        src = fixture["source"]
        # Match the exact opaque source_revision of the shared fixture to reproduce the C IDs.
        plan = freeze_work(SourceRef(**src), fixture["recipe_revision"], "".join(s * n for s, n in case["segments"]))
        w = Work("transcript_extraction", Part(src["source_kind"], src["source_id"], src["source_revision"],
                                               plan.plan_id, **dataclasses.asdict(plan.units[0])))
        self.worker = FakeWorker(self.db, (w,))
        self.assertEqual(self.run_units((w,)), Report(1, "complete"))
        self.assertEqual(self.worker.requests, [{"stage": "transcript_extraction", "primary": {
            **{k: src[k] for k in ("source_kind", "source_id", "source_revision")},
            "plan_id": case["plan_id"], **case["units"][0]}, "context": []}])

    def test_503_fallback_is_worker_owned_one_execute_per_unit(self):
        self.worker.fallback_on_503 = True
        self.assertEqual(self.run_units(), Report(2, "complete"))
        self.assertEqual(self.worker.sends, ["gemini:classified-503", "configured:200"] * 2)
        self.assertEqual(len(self.worker.requests), 2)
        self.assertEqual(self.db.events, ["execute", "guard", "record", "reconcile"] * 2)

    def test_unknown_503_at_runner_is_not_permission_to_retry(self):
        self.worker.edit_response = lambda _: {"http_status": 503}
        self.assertEqual(self.run_units(), Report(0, "held"))
        self.assertEqual(len(self.worker.sends), 1)
        self.assertFalse(self.db.applied)

    def test_missing_or_wrong_run_fence_and_overlong_expired_lease(self):
        for lease in (None, Lease(Run("other", "run-10"), 9, 2000), Lease(RUN, True, 2000),
                      Lease(RUN, 9, self.now), Lease(RUN, 9, self.now + 300001)):
            self.worker.lease = lease
            self.assertEqual(self.run_units(), Report(0, "pending"))
        self.assertFalse(self.worker.sends)

    def test_malformed_manifests_and_missing_validator_prevent_claim(self):
        w = self.units[0]
        for p in (dataclasses.replace(w.primary, ordinal=True), dataclasses.replace(w.primary, end_byte=8193),
                  dataclasses.replace(w.primary, unit_id="url"), dataclasses.replace(w.primary, source_id="\ud800")):
            self.assertEqual(self.run_units((dataclasses.replace(w, primary=p),)), Report(0, "invalid"))
        self.assertEqual(self.run_units((dataclasses.replace(w, context=(w.primary,)),)), Report(0, "invalid"))
        self.assertEqual(self.run_units((w, w)), Report(0, "invalid"))
        self.assertEqual(self.run_units(validators={}), Report(0, "invalid"))
        self.assertEqual(self.worker.claims, 0)

    def test_effective_evidence_only_optional_alias_gaps(self):
        a, b = self.units
        c = make_work(source_id="other")[0]
        w = dataclasses.replace(a, context=(b.primary, c.primary))
        evidence = (("s1", a.primary), ("c7", c.primary))
        self.worker = FakeWorker(self.db, (w,))
        self.worker.edit_response = lambda r: dataclasses.replace(r, evidence=evidence)
        observed = []
        self.validator = lambda _, refs, __: (observed.extend(refs) or {}, [])
        self.assertEqual(self.run_units((w,)), Report(1, "complete"))
        self.assertEqual(tuple(observed), evidence)

    def test_response_substitution_rejected(self):
        a, b = self.units
        changes = [lambda r: dataclasses.replace(r, receipt=dataclasses.replace(r.receipt, work=b)),
                   lambda r: dataclasses.replace(r, receipt=dataclasses.replace(r.receipt, claim_generation=True)),
                   lambda r: dataclasses.replace(r, evidence=(("s1", b.primary),)),
                   lambda r: dataclasses.replace(r, evidence=(("s1", a.primary), ("c1", b.primary))),
                   lambda r: dataclasses.replace(r, reply=""),
                   lambda r: dataclasses.replace(r, reply="x" * (1024 * 1024 + 1)),
                   lambda _: "complete"]
        for change in changes:
            self.worker = FakeWorker(self.db, self.units)
            self.worker.edit_response = change
            self.assertEqual(self.run_units(), Report(0, "held"))
            self.assertEqual(len(self.worker.sends), 1)
            self.assertFalse(self.db.applied)

    def test_unknown_charge_or_lost_reply_persists_across_runner_restart(self):
        self.worker.drop_after_send = True
        self.assertEqual(self.run_units(), Report(0, "held"))
        self.worker.drop_after_send = False
        self.assertEqual(self.run_units(), Report(0, "held"))
        self.assertEqual(len(self.worker.sends), 1)
        self.assertFalse(self.db.applied)

    def test_validation_errors_and_raced_guards_never_advance(self):
        def run_case(validate):
            self.db = DB()
            self.worker = FakeWorker(self.db, self.units)
            self.validator = validate
            self.assertEqual(self.run_units(), Report(0, "held"))
            self.now = 1000  # a newly authorized lease cannot clear a previous durable hold
            self.assertEqual(self.run_units(), Report(0, "held"))
            self.assertEqual(len(self.worker.sends), 1)
            self.assertFalse(self.db.applied)
            self.assertFalse(self.db.receipts)

        run_case(lambda *_: ({"partial": 1}, ["invalid evidence"]))
        run_case(lambda *_: ({}, ""))
        for attr, value in (("active", False), ("current", False), ("claim", 10)):
            run_case(lambda *_, a=attr, v=value: (setattr(self.db, a, v) or {}, []))
        run_case(lambda *_: (setattr(self, "now", self.worker.lease.expires_at_ms) or {}, []))

    def test_crash_while_recording_rolls_back_and_holds(self):
        self.db.write_fault = True
        self.assertEqual(self.run_units(), Report(0, "held"))
        self.db.write_fault = False
        self.assertEqual(self.run_units(), Report(0, "held"))
        self.assertEqual(self.db.applied, [])
        self.assertEqual(len(self.worker.sends), 1)

    def test_lost_commit_ack_requires_exact_receipt(self):
        self.db.lose_ack = True
        self.assertEqual(self.run_units(), Report(2, "complete"))
        self.assertEqual(self.run_units(), Report(2, "complete"))
        self.assertEqual(len(self.db.applied), 2)
        self.assertEqual(len(self.worker.sends), 2)

    def test_lost_commit_ack_wrong_receipt_blocks_other_unit(self):
        self.db.lose_ack = True
        self.db.read_filter = lambda r: dataclasses.replace(r, attempt_id="other") if r else None
        self.assertEqual(self.run_units(), Report(0, "held"))
        self.assertEqual(len(self.db.applied), 1)
        self.assertEqual(len(self.worker.sends), 1)
        self.assertNotIn("reconcile", self.db.events)

    def test_lost_reconciliation_stops_batch_resume_without_regeneration(self):
        self.worker.edit_ack = lambda _: "held"
        self.assertEqual(self.run_units(), Report(0, "held"))
        self.assertEqual(len(self.worker.sends), 1)
        self.worker.edit_ack = lambda r: r
        self.assertEqual(self.run_units(), Report(2, "complete"))
        self.assertEqual(len(self.db.applied), 2)
        self.assertEqual(len(self.worker.sends), 2)

    def test_reconcile_rejects_conflicting_receipt_and_bare_success(self):
        for bad_ack in (lambda _: "complete",
                        lambda c: Completed(dataclasses.replace(c.receipt, attempt_id="other")),
                        lambda c: Completed(dataclasses.replace(c.receipt, claim_generation=10)),
                        lambda c: Completed(dataclasses.replace(c.receipt, work=self.units[1]))):
            self.db = DB()
            self.worker = FakeWorker(self.db, self.units)
            self.worker.edit_ack = bad_ack
            self.assertEqual(self.run_units(), Report(0, "held"))
            self.assertEqual(len(self.worker.requests), 1)
            self.assertEqual(len(self.db.applied), 1)

    def test_completed_applied_in_a_prior_authorized_run_does_not_resend(self):
        w = self.units[0]
        prior = Receipt(Run(RUN.workspace_id, "prior-run"), 3, "prior-attempt", w)
        self.db.receipts[(RUN.workspace_id, w)] = prior
        self.worker.held[w] = prior
        self.assertEqual(self.run_units((w,)), Report(1, "complete"))
        self.assertEqual(self.worker.sends, [])
        self.assertEqual(self.db.applied, [])
        self.assertEqual(self.db.events, ["execute"])

    def test_completed_for_another_attempt_is_not_accepted(self):
        self.assertEqual(self.run_units(self.units[:1]), Report(1, "complete"))
        self.worker.edit_response = lambda c: Completed(dataclasses.replace(c.receipt, attempt_id="not-this-attempt"))
        self.assertEqual(self.run_units(), Report(0, "held"))
        self.assertEqual(len(self.worker.sends), 1)

    def test_no_sensitive_output_when_provider_or_validator_throws(self):
        def raises(*_):
            raise RuntimeError(REPLY)

        self.validator = raises
        stream = io.StringIO()
        with redirect_stdout(stream), redirect_stderr(stream), self.assertNoLogs(level="DEBUG"):
            outcome = self.run_units()
        self.assertEqual(stream.getvalue(), "")
        self.assertEqual(outcome, Report(0, "held"))
        receipt = next(iter(self.worker.held.values()))
        self.assertNotIn("synthetic private", repr((Accepted(receipt, (), REPLY), outcome)))
