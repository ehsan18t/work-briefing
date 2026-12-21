"""Local stdio peer for the Node integration test. Synthetic fixtures only; no HTTP or credentials."""
import json
import sqlite3
import sys
from contextlib import closing
from dataclasses import asdict

from core.ai_work_units import SourceRef, freeze_work
from jobs.ai_client import Accepted, Completed, Lease, Part, Receipt, Run, Work, run_hosted_ai
from jobs.ai_receipts import SyntheticTranscriptCheckpoints, install_synthetic_schema, validate_synthetic


def rpc(method, **fields):
    print(json.dumps({"method": method, **fields}), flush=True)
    return json.loads(input())


def receipt(data):
    w = data["work"]
    return Receipt(Run(**data["run"]), data["claim_generation"], data["attempt_id"],
                   Work(w["stage"], Part(**w["primary"]), tuple(Part(**p) for p in w["context"])))


def envelope(data):
    if isinstance(data, str):
        return data
    if data["kind"] == "completed":
        return Completed(receipt(data["receipt"]))
    if data["kind"] != "accepted":
        return "held"
    return Accepted(receipt(data["receipt"]), tuple((a, Part(**p)) for a, p in data["evidence"]), data["reply"])


class Worker:
    def claim(self, run):
        value = rpc("claim", run=asdict(run))
        return None if value is None else Lease(Run(**value["run"]), value["claim_generation"], value["expires_at_ms"])

    def execute(self, lease, request):
        return envelope(rpc("execute", lease=asdict(lease), request=request))

    def reconcile(self, lease, candidate):
        return envelope(rpc("reconcile", lease=asdict(lease), receipt=asdict(candidate)))


def main():
    cfg = json.loads(input())
    run = Run(**cfg["run"])
    ref = SourceRef(run.workspace_id, "transcript", cfg["source_id"], cfg["revision"])
    plan = freeze_work(ref, "transcript.extract:v1", cfg["text"])
    u, = plan.units
    w = Work("transcript_extraction", Part(ref.source_kind, ref.source_id, ref.source_revision,
                                           plan.plan_id, u.unit_id, u.ordinal, u.start_byte, u.end_byte))

    def connect():
        return sqlite3.connect(cfg["db"])

    if cfg["init"]:
        with closing(connect()) as db:
            install_synthetic_schema(db, run.workspace_id)
    store = SyntheticTranscriptCheckpoints(run.workspace_id, connect, lambda: cfg["now"], mode="full")
    report = run_hosted_ai(run, cfg["mode"], (w,), worker=Worker(), checkpoints=store,
                           validators={w.stage: validate_synthetic}, now_ms=lambda: cfg["now"])
    print(json.dumps({"method": "report", **asdict(report)}), flush=True)


if __name__ == "__main__":
    main()
