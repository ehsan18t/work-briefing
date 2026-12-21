import hashlib
import io
import json
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import yaml

from jobs import hosted_release as hr

BASE = Path(__file__).resolve().parents[1]
RUN = "00000000-0000-4000-8000-000000000001"
WORK = {"stage":"transcript_extraction","primary":{"source_kind":"transcript","source_id":"fixture","source_revision":"v1",
        "plan_id":"4"*64,"unit_id":"7"*64,"ordinal":0,"start_byte":0,"end_byte":3},"context":[]}
TOKEN="aaa.bbb.ccc"


def fixture(mode):
    calls = []
    worker_checkpoints = {}
    def transport(host,path,headers,raw,timeout):
        assert host == hr.ORIGIN[8:]
        assert "Cookie" not in headers and headers["Authorization"] == "Bearer "+TOKEN
        req=json.loads(raw)
        echo={k:req[k] for k in ("v","request_id","app_run_id","workspace_id") if k in req}
        op=path.rsplit("/",1)[-1]; calls.append(op)
        assert req["app_run_id"]==RUN
        receipt={"workspace_id":"w","app_run_id":RUN,"claim_generation":4,"attempt_id":"attempt","work":WORK}
        proof={"recipe":hr.RECIPE,"message_sha256":"f"*64,"reply_sha256":hashlib.sha256(b"private").hexdigest(),"settings_version":9}
        if op=="prepare":
            assert "workspace_id" not in req and "X-Briefing-AI-Lease" not in headers
            if mode=="other nonce":return json.dumps({**echo,"request_id":"wrong","kind":"prepared"}).encode()
            if mode=="extra key":return json.dumps({**echo,"kind":"pending","token":TOKEN}).encode()
            res={"kind":"prepared","workspace_id":"w","work":WORK, "recipe":hr.RECIPE,"message_sha256":"f"*64,"settings_version":9}
        elif op=="claim":
            res={"kind":"claimed","claim_generation":4,"expires_at_ms":2000,"lease_token":"a"*32}
        elif op=="execute":
            assert headers["X-Briefing-AI-Lease"]=="a"*32 and req["work"]==WORK
            if mode=="loss":raise RuntimeError("private")
            if mode=="historical":res={"kind":"completed","receipt":receipt,"proof":proof}
            else:
                # Test double for Worker-owned signed apply, independently tested by the receipt lane.
                # An Accepted response does not imply this commit occurred.
                key = (RUN, "w", 4, "attempt")
                if mode=="worker committed":worker_checkpoints[key]={"kind":"completed","receipt":receipt,"proof":proof}
                if mode=="different proof":worker_checkpoints[key]={"kind":"completed","receipt":receipt,"proof":{**proof,"message_sha256":"3"*64}}
                if mode=="other attempt":worker_checkpoints[(RUN,"w",4,"other")]={"kind":"completed","receipt":{**receipt,"attempt_id":"other"},"proof":proof}
                res={"kind":"accepted","receipt":receipt,"evidence":[{"alias":"s1","part":WORK["primary"]}],"reply":"private","proof":proof}
        else:
            assert op=="reconcile" and req["attempt_id"]=="attempt" and "reply" not in req and "receipt" not in req
            res=worker_checkpoints.get((RUN,req["workspace_id"],req["claim_generation"],req["attempt_id"]),{"kind":"held"})
        return json.dumps({**echo,**res}).encode()
    return calls,transport


class ReleaseTests(unittest.TestCase):
    def test_workflow_is_isolated_and_locked(self):
        file=".github/workflows/hosted-ai.yml"
        raw=(BASE/file).read_text()
        doc=yaml.load(raw,Loader=yaml.BaseLoader)
        self.assertEqual(set(doc["on"]),{"workflow_dispatch"})
        self.assertEqual(set(doc["on"]["workflow_dispatch"]["inputs"]),{"run_id","hosted_ai_v1"})
        self.assertEqual(doc["permissions"],{})
        job=doc["jobs"]["transcript"]
        self.assertEqual(job["permissions"],{"contents":"read","id-token":"write"})
        self.assertEqual(job["name"],"hosted-transcript-v1")
        self.assertNotIn("secrets.",raw); self.assertNotIn("pip install",raw)
        self.assertEqual(job["steps"][0]["with"],{"ref":"${{ github.sha }}","persist-credentials":"false"})
        self.assertRegex(job["steps"][-1]["run"],r"docker\.io/library/python@sha256:[a-f0-9]{64}")
        self.assertEqual(job["steps"][-1]["env"],{"WB_RUN_ID":"${{ inputs.run_id }}"})
        manifest=(BASE/"release/hosted-ai.sha256").read_text()
        locked={}
        for line in manifest.splitlines():
            digest, name=line.split("  ")
            self.assertNotIn(name,locked)
            self.assertEqual(hashlib.sha256((BASE/name).read_bytes()).hexdigest(),digest)
            locked[name]=digest
        self.assertEqual(set(locked),{file,"core/__init__.py","core/ai_work_units.py","jobs/__init__.py","jobs/ai_client.py","jobs/ai_http_client.py","jobs/hosted_release.py"})
        self.assertNotIn("refresh.yml",raw)
    def test_entry(self):
        for mode,expected,ops in [
          ("worker committed","complete","prepare claim execute reconcile"),("historical","complete","prepare claim execute"),
          ("loss","held","prepare claim execute"),("accepted only","held","prepare claim execute reconcile"),
          ("other attempt","held","prepare claim execute reconcile"),("different proof","held","prepare claim execute reconcile"),
          ("extra key","held","prepare"),("other nonce","held","prepare")]:
            with self.subTest(mode=mode):
                calls,send=fixture(mode)
                self.assertEqual(hr.run_one(RUN,lambda:TOKEN,send,now_ms=lambda:1000),expected)
                self.assertEqual(calls,ops.split())
    def test_oidc_destination(self):
        seen=[]
        def get(host,target,token):
            seen.append((host,target,token));return b'{"value":"aaa.bbb.ccc"}'
        base="https://pipelines.actions.githubusercontent.com/x/_apis/distributedtask/hubs/build/plans/p/jobs/j/idtoken?api-version=2.0"
        env={"ACTIONS_ID_TOKEN_REQUEST_URL":base,"ACTIONS_ID_TOKEN_REQUEST_TOKEN":"request-token"}
        self.assertEqual(hr.oidc_supplier(env,get)(),TOKEN)
        self.assertIn("audience=https%3A%2F%2F",seen[0][1])
        self.assertNotIn("request-token",seen[0][1])
        for wrong in [base.replace(".com/"," .com/"),base.replace(".com/",".com.other/"),base.replace("https:","http:"),
                      base.replace("pipelines.","user@pipelines."),base.replace("/idtoken","/other"),base+"&audience=other"]:
            with self.assertRaises(ValueError):hr.oidc_supplier({**env,"ACTIONS_ID_TOKEN_REQUEST_URL":wrong},get)
        self.assertEqual(len(seen),1)
    def test_no_work_raw_or_ambient_error_in_stdout(self):
        with patch.dict("os.environ",{"WB_RUN_ID":RUN,"ACTIONS_ID_TOKEN_REQUEST_TOKEN":"private"},clear=True), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(hr.main(),1)
        self.assertEqual(out.getvalue(),"hosted transcript: held\n")
        self.assertEqual(hr.run_one("not-a-uuid",lambda:self.fail("no token read")),"held")
