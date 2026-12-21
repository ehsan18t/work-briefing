"""Synthetic HTTP boundary, no live credentials, provider, workflow, or network."""
import hashlib
import io
import json
import unittest
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from dataclasses import asdict, replace
from email.message import Message
from unittest.mock import Mock, patch

from jobs.ai_client import Accepted, Completed, Part, Run, Work, run_hosted_ai
from jobs.ai_http_client import HostedTranscriptWorker, _https

RUN = Run("workspace-1", "run-2")
WORK = Work("transcript_extraction", Part("transcript", "file-3", "rev-4", "1"*64, "2"*64, 0, 0, 50))
REPLY = "title: synthetic private result"
MESSAGE = "b"*64
CAP = "a"*64
ORIGIN = "https://work-briefing.test"
RECIPE = "transcript.extract.legacy-yaml:v1"


class Peer:
    def __init__(self):
        self.calls = []
        self.edit = lambda _op, answer: answer
        self.tick = 50_000
        self.tokens = 0
        self.db = {}
        self.accepted = None
        self.proof = dict(recipe=RECIPE, settings_version=11, message_sha256=MESSAGE,
                          reply_sha256=hashlib.sha256(REPLY.encode()).hexdigest())
        self.work = WORK
        self.worker = HostedTranscriptWorker(ORIGIN, RUN, WORK, MESSAGE, 11, self.token,
                                             post=self.post, now_ms=lambda: self.tick)

    def token(self):
        self.tokens += 1
        return f"header.fixture{self.tokens}.end"

    def post(self, host, path, headers, body, timeout):
        req = json.loads(body)
        base = {k: req[k] for k in ("v", "request_id", "workspace_id", "app_run_id")}
        op = path.split("/")[-1]
        self.calls.append((host, path, dict(headers), req))
        if op == "claim":
            answer = dict(kind="claimed", claim_generation=2, expires_at_ms=100_000, lease_token=CAP)
        elif op == "execute":
            self.accepted = dict(workspace_id=RUN.workspace_id, app_run_id=RUN.app_run_id, claim_generation=2,
                                 attempt_id="held-attempt", work=WORK.request())
            answer = dict(kind="accepted", receipt=deepcopy(self.accepted),
                          evidence=[dict(alias="s1", part=asdict(WORK.primary))], reply=REPLY,
                          proof=deepcopy(self.proof))
        else:
            durable = self.db.get(req["attempt_id"])
            answer = {"kind": "completed", **deepcopy(durable)} if durable else {"kind": "held"}
        answer = self.edit(op, {**base, **answer})
        return answer if isinstance(answer, bytes) else json.dumps(answer).encode()


class HttpFacadeTests(unittest.TestCase):
    def test_single_transcript_runs_through_port_with_only_refs_and_authoritative_receipt(self):
        peer = Peer()
        saved = {}
        db = Mock()
        tx = Mock()
        tx.receipt.side_effect = lambda w: saved.get(w)
        tx.guarded.return_value = True
        def record(r):
            saved[r.work] = r
            peer.db[r.attempt_id] = {"receipt": deepcopy(peer.accepted), "proof": deepcopy(peer.proof)}
        tx.record.side_effect = record
        db.atomic.side_effect = lambda workspace, f: f(tx)
        db.read.side_effect = lambda workspace, w: saved.get(w)
        def validate(w, refs, reply):
            self.assertEqual((w, refs, reply), (WORK, (("s1", WORK.primary),), REPLY))
            return {"validated": True}, []
        report = run_hosted_ai(RUN, "transcripts_only", (WORK,), worker=peer.worker, checkpoints=db,
                               validators={WORK.stage:validate}, now_ms=lambda:peer.tick)
        self.assertEqual((report.status, report.completed), ("complete", 1))
        reqs = [r for _, _, _, r in peer.calls]
        base = {"v","request_id","workspace_id","app_run_id"}
        self.assertEqual([set(r) for r in reqs], [base, base|{"claim_generation","work"}, base|{"claim_generation","attempt_id"}])
        self.assertEqual(len({r["request_id"] for r in reqs}), 3)
        self.assertEqual(reqs[1]["work"], WORK.request())
        self.assertFalse(any(REPLY in str(r) or CAP in str(r) or MESSAGE in str(r) for r in reqs))
        for i, (host, path, headers, _r) in enumerate(peer.calls):
            self.assertEqual(host, ORIGIN[8:])
            self.assertEqual(path, "/api/job/ai/v1/"+("claim","execute","reconcile")[i])
            self.assertEqual(headers["Authorization"], f"Bearer header.fixture{i+1}.end")
            self.assertEqual(headers.get("X-Briefing-AI-Lease"), CAP if i else None)
        self.assertEqual(peer.worker.proof_for(saved[WORK]).message_sha256, MESSAGE)
        tx.apply.assert_called_once_with(WORK, {"validated": True})

    def test_local_idle_and_bad_target_never_fetch_token(self):
        p = Peer()
        self.assertEqual(run_hosted_ai(RUN, "sources_only", (WORK,), worker=p.worker, checkpoints=None,
                                      validators={}, now_ms=lambda:p.tick).status, "idle")
        self.assertEqual(run_hosted_ai(RUN, "full", (), worker=p.worker, checkpoints=None,
                                      validators={}, now_ms=lambda:p.tick).status, "idle")
        self.assertIsNone(p.worker.claim(Run("other", RUN.app_run_id)))
        for origin in ("http://foo.test", "https://user@foo.test", ORIGIN+"/api/job/google-token",
                       ORIGIN+"?x", ORIGIN+"#hi", ORIGIN+":8443", "https://127.0.0.1"):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                HostedTranscriptWorker(origin, RUN, WORK, MESSAGE, 11, p.token)
        self.assertEqual(p.tokens, 0)

    def test_invalid_claim_never_yields_lease_or_retries(self):
        changes = [("v",True), ("request_id","wrong"), ("app_run_id","other"), ("lease_token","token\r\nunsafe"),
                   ("claim_generation",True), ("expires_at_ms",50_000), ("expires_at_ms",9999999), ("extra",1)]
        for k,v in changes:
            p=Peer(); p.edit=lambda op,d:{**d,k:v}
            with self.subTest(k=k,v=v):
                self.assertIsNone(p.worker.claim(RUN)); self.assertIsNone(p.worker.claim(RUN))
                self.assertEqual(len(p.calls),1)

    def test_send_rejects_injected_fields_and_bool_refs_without_transmission(self):
        for path, val in [(("url",), "https://other.test"),(("primary","ordinal"),False),
                          (("primary","end_byte"),50.0), (("primary","source_revision"), "other"),
                          (("context",),[asdict(WORK.primary)])]:
            p=Peer(); lease=p.worker.claim(RUN); req=WORK.request()
            if len(path)==2: req[path[0]][path[1]]=val
            else: req[path[0]]=val
            self.assertEqual(p.worker.execute(lease,req),"held")
            self.assertEqual(len(p.calls),1)
        p=Peer(); lease=p.worker.claim(RUN);p.tick=100_001
        self.assertEqual(p.worker.execute(lease,WORK.request()),"held");self.assertEqual(p.tokens,1)

    def test_wrong_envelope_evidence_and_proof_never_become_accepted(self):
        mods = [lambda d:d.update(app_run_id="different"), lambda d:d.update(v=True), lambda d:d.update(request_id="other"),
                lambda d:d["receipt"].update(claim_generation=True), lambda d:d["receipt"].update(workspace_id="other"),
                lambda d:d["receipt"]["work"]["primary"].update(ordinal=False), lambda d:d["proof"].update(settings_version=12),
                lambda d:d["proof"].update(recipe="transcript.extract:v1"), lambda d:d["proof"].update(message_sha256="a"*64),
                lambda d:d["proof"].update(reply_sha256="c"*64), lambda d:d.update(reply="edited"),
                lambda d:d["evidence"][0].update(alias="c1"), lambda d:d["evidence"][0]["part"].update(source_revision="older"),
                lambda d:d["evidence"].append(deepcopy(d["evidence"][0])),lambda d:d.update(reply="x"*32769)]
        for mod in mods:
            p=Peer(); lease=p.worker.claim(RUN)
            def edit(op,d):
                mod(d);return d
            p.edit=edit
            with self.subTest(mod=mod):
                self.assertEqual(p.worker.execute(lease,WORK.request()),"held")
                self.assertEqual(p.worker.execute(lease,WORK.request()),"held")
                self.assertEqual(len(p.calls),2)

    def test_completed_requires_current_render_even_for_the_exact_same_work_id(self):
        for old in (False, True):
            for proof in (None, {"message_sha256": "a" * 64}, {"settings_version": 7}, {}, {"reply_sha256": ""}):
                p = Peer()
                lease = p.worker.claim(RUN)

                def edit(op, d):
                    if old:
                        d["receipt"].update(app_run_id="older",claim_generation=1)
                    d["kind"] = "completed"
                    del d["evidence"], d["reply"]
                    if proof is None:
                        del d["proof"]
                    else:
                        d["proof"].update(proof)
                    return d

                p.edit = edit
                with self.subTest(old=old, proof=proof):
                    out = p.worker.execute(lease, WORK.request())
                    if proof == {}:
                        self.assertIsInstance(out, Completed)
                        self.assertEqual(out.receipt.run.app_run_id, "older" if old else RUN.app_run_id)
                        self.assertIsNone(p.worker.proof_for(out.receipt))
                    else:
                        self.assertEqual(out, "held")
                    self.assertEqual(p.worker.execute(lease, WORK.request()), "held")
                    self.assertEqual(len(p.calls), 2)

    def test_reconcile_requires_exact_durable_receipt_and_the_accepted_render_proof(self):
        for change in (lambda r,p: {"kind": "completed"},
                       lambda r,p: {"kind": "completed", "receipt": r},
                       lambda r,p: {"kind": "completed", "receipt": {**r, "attempt_id": "other"}, "proof": p},
                       lambda r,p: {"kind": "completed", "receipt": r, "proof": {**p, "reply_sha256": "a" * 64}},
                       lambda r,p: {"kind": "completed", "receipt": r, "proof": {**p, "message_sha256": "a" * 64}}):
            p = Peer()
            lease = p.worker.claim(RUN)
            a = p.worker.execute(lease, WORK.request())
            self.assertIsInstance(a, Accepted)

            def edit(op, d):
                base = {k: d[k] for k in ("v", "request_id", "workspace_id", "app_run_id")}
                return base | change(p.accepted, p.proof)

            p.edit = edit
            self.assertEqual(p.worker.reconcile(lease, a.receipt), "held")
            self.assertEqual(p.worker.reconcile(lease, a.receipt), "held")
            self.assertEqual(len(p.calls), 3)

    def test_wire_labels_match_worker_trim_control_and_utf16_bounds(self):
        p = Peer()
        for bad in (" padded", "trailing\u2008", "\ufeffhidden", "embedded\x7fdel", "nul\0here", "\ud800",
                    "a" * 513, "\U0001f642" * 257):
            with self.subTest(codepoints=ascii(bad)[:30]):
                for run, work in ((replace(RUN, workspace_id=bad), WORK),
                                  (replace(RUN, app_run_id=bad), WORK),
                                  (RUN, replace(WORK, primary=replace(WORK.primary, source_id=bad))),
                                  (RUN, replace(WORK, primary=replace(WORK.primary, source_revision=bad)))):
                    with self.assertRaises(ValueError):
                        HostedTranscriptWorker(ORIGIN, run, work, MESSAGE, 11, p.token)
                q = Peer()
                lease = q.worker.claim(RUN)
                def edit(op, d):
                    d["receipt"]["attempt_id"] = bad
                    return d
                q.edit = edit
                self.assertEqual(q.worker.execute(lease, WORK.request()), "held")
        self.assertEqual(p.tokens, 0)

    def test_ambiguous_reply_does_not_echo_secrets_or_retry(self):
        for response in [b'{"kind":"accepted","kind":"held"}',b"\xff",b" "*(256*1024+1),b'{"v":NaN}',None]:
            p=Peer();l=p.worker.claim(RUN)
            def edit(op,d):
                if response is None: raise TimeoutError(REPLY)
                return response
            p.edit=edit; stream=io.StringIO()
            with redirect_stdout(stream),redirect_stderr(stream):
                self.assertEqual(p.worker.execute(l,WORK.request()),"held")
                self.assertEqual(p.worker.execute(l,WORK.request()),"held")
            self.assertEqual(stream.getvalue(),"");self.assertEqual(len(p.calls),2)

    def test_real_post_boundary_checks_redirects_encoding_and_body_limit_without_network(self):
        for code,ctype,extra,body,valid in [
            (200,"application/json",[],b"{}",True),(307,"application/json",[("Location","https://other.test")],b"",False),
            (200,"text/html",[],b"{}",False),(200,"application/json; charset=utf-16",[],b"{}",False),(200,"application/json",[("Content-Encoding","gzip")],b"{}",False),
            (200,"application/json",[("Content-Length","262145")],b"",False),
            (200,"application/json",[("Content-Length","2"),("Content-Length","2")],b"{}",False),
            (200,"application/json",[("Content-Length","9")],b"{}",False),
            (200,"application/json",[],b" "*(256*1024+1),False)]:
            with self.subTest(code=code,extra=extra),patch("jobs.ai_http_client.http.client.HTTPSConnection") as http:
                sock=http.return_value; resp=sock.getresponse.return_value
                resp.status=code; resp.headers=Message();resp.headers["Content-Type"]=ctype
                for k,v in extra: resp.headers[k]=v
                resp.read1.side_effect=io.BytesIO(body).read
                if valid: self.assertEqual(_https(ORIGIN[8:],"/fixed",{},b"{}",1.0),b"{}")
                else:
                    with self.assertRaises(ValueError): _https(ORIGIN[8:],"/fixed",{},b"{}",1.0)
                http.assert_called_once();sock.request.assert_called_once();sock.close.assert_called_once()
