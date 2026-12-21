"""Run the real sterile collector over a bounded synthetic stdio transport, never network."""
import json
import socket
import sys

from jobs.hosted_release import ORIGIN, run_one


def refuse(*args, **kwargs):
    raise RuntimeError("network forbidden in stdio fixture")


socket.socket = refuse
config = json.loads(sys.stdin.readline(32000))


def post(host, path, headers, body, timeout):
    if "https://" + host != ORIGIN or not path.startswith("/api/job/ai/v1/") or len(body) > 16384:
        raise ValueError("unexpected fixture request")
    print(json.dumps({"path": path, "headers": headers, "body": json.loads(body)}), flush=True)
    answer = json.loads(sys.stdin.readline(65536))
    if answer is None:
        raise OSError("fixture lost acknowledgment")
    return json.dumps(answer).encode()


print(json.dumps({"result": run_one(config["run"], lambda: config["token"], post=post)}), flush=True)
