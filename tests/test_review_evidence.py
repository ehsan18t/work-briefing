"""Exercise the saved prompt/reply CLI and guarded checkpoint with synthetic workspaces."""
import io
import json
import tempfile
import unittest
from contextlib import chdir, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from core.db import WorkspaceDB
from jobs import manual, snapshot
from test_hosted import add_task, workspace


def stamp(hour):
    return f"2026-06-01T{hour}:00Z"


def message(db, key, text, when, sender, thread=None):
    typ = key.split(":", 1)[0]
    payload = {"sender": sender, "text": text} if typ == "chat" else {"from": sender, "body": text}
    db.upsert_raw_item(source_key=key, source_type=typ, thread_id=thread, item_timestamp=when,
                       container="Shared Label" if typ == "chat" else "gmail", modified_token=when,
                       payload=payload, mark_unprocessed=False)


def wait(db, ident, title, keys=()):
    db.execute("INSERT INTO notes(id,type,title,who,first_seen,sources_json) VALUES(?,'waiting',?,'Ana',?,?)",
               (ident, title, "2026-06-12T09:00:00Z", json.dumps(keys)))


class ManualReview(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(chdir(tmp))
        self.remote = workspace(Path(tmp))
        self.addCleanup(self.remote.conn.close)
        self.remote.execute("INSERT INTO settings(id,version,data_json,updated_at) VALUES(1,1,?,'now')", (
            json.dumps({"user": {"name": "Sam Doe", "email": "sam@example.invalid", "timezone": "UTC"}}),))
        self.enterContext(patch.object(manual, "Platform", return_value=Mock(group_db=lambda _: self.remote)))
        self.enterContext(patch.object(manual, "control", return_value=Mock(execute=lambda *_: [{"db_url": "https://example.invalid"}])))

    def cli(self, *args):
        out = io.StringIO()
        with patch("sys.argv", ["jobs.manual", *args]), redirect_stdout(out):
            manual.main()
        return out.getvalue()

    def pull(self):
        self.cli("pull", "sam@example.invalid")
        self.db = WorkspaceDB(manual.LOCAL, manual.WORK / "backups")

    def items(self):
        self.cli("review-next")
        data = json.loads(manual.REVIEW_PROMPT.read_text().split("\nDATA\n")[1])
        return {i["id"]: i for i in data["items"]}

    def reply(self, *decisions):
        path = Path("reply.json")
        path.write_text(json.dumps({"verdicts": list(decisions)}))
        return self.cli("review-apply", str(path))

    def done(self, item, proof):
        return {"id": item, "verdict": "done", "proof": proof}

    def dup(self, item, target):
        return {"id": item, "verdict": "duplicate", "duplicate_of": target}

    def open_notes(self):
        return {n["id"] for n in self.remote.execute("SELECT id FROM notes WHERE closed_at IS NULL")}

    def test_actual_manual_cli_binds_later_proof_to_each_task_and_note(self):
        a = "chat:spaces/A/messages/ask"
        b = "chat:spaces/B/messages/ask"
        later_b = "chat:spaces/B/messages/reask"
        add_task(self.remote, "T-001", "Publish a sample", sources_json=json.dumps([a]))
        add_task(self.remote, "T-002", "Move a crate", sources_json=json.dumps([b, later_b]))
        wait(self.remote, "W-001", "Receiver will send a permit", ["gmail:ask"])
        self.pull()
        message(self.db, a, "Publish a sample", stamp("08:00"), "Ana")
        message(self.db, b, "Move a crate", stamp("08:00"), "Ana")
        message(self.db, later_b, "Still needed", "2026-06-01T15:00:00+05:00", "Ana")
        message(self.db, "chat:spaces/A/messages/done", "Uploaded here", stamp("09:30"), "Sam Doe")
        message(self.db, "chat:spaces/B/messages/early", "Moved it", stamp("09:45"), "Sam Doe")
        message(self.db, "chat:spaces/B/messages/equal", "Same instant", stamp("10:00"), "Sam Doe")
        message(self.db, "gmail:ask", "I owe you the permit", stamp("08:00"), "Ana", "thread")
        message(self.db, "gmail:answer", "Attached", stamp("09:00"), "Ana", "thread")
        message(self.db, "gmail:other", "Morning", stamp("09:30"), "Sam Doe")
        items = self.items()
        self.assertEqual([m["text"] for m in items["T-001"]["later"]], ["Uploaded here"])
        self.assertEqual(items["T-002"]["later"], [])
        self.assertEqual([m["text"] for m in items["W-001"]["later"]], ["Attached"])
        alias = items["T-001"]["later"][0]["a"]
        self.reply(self.done("T-002", alias), self.done("T-001", alias), self.done("W-001", items["W-001"]["later"][0]["a"]))
        self.cli("push")
        self.assertEqual(self.remote.execute("SELECT status FROM tasks ORDER BY id"), [{"status": "completed"}, {"status": "open"}])
        self.assertNotIn("W-001", self.open_notes())

    def test_saved_legacy_manifest_requires_rebuild_and_changed_evidence_is_not_reused(self):
        ask = "chat:spaces/A/messages/ask"
        add_task(self.remote, "T-001", "Return ledger", sources_json=json.dumps([ask]))
        self.pull()
        message(self.db, ask, "Return ledger", stamp("08:00"), "Ana")
        key = "chat:spaces/A/messages/done"
        message(self.db, key, "Here it is", stamp("09:00"), "Sam Doe")
        items = self.items()
        alias = items["T-001"]["later"][0]["a"]
        manual.REVIEW_BATCH.write_text(json.dumps({"ids": ["T-001"], "proofs": {alias: key}, "refs": {"T-001": []}}))
        with self.assertRaises(SystemExit):
            self.reply(self.done("T-001", alias))
        self.items()
        with self.db.connect() as conn:
            conn.execute("UPDATE raw_items SET payload_json=? WHERE source_key=?", ('{"sender":"Sam Doe","text":"Still pending"}', key))
        self.reply(self.done("T-001", alias))
        self.assertEqual(self.db.get_task_status_map()["T-001"], "open")
        alias = self.items()["T-001"]["later"][0]["a"]
        with self.db.connect() as conn:
            conn.execute("UPDATE tasks SET title='A new ask' WHERE id='T-001'")
        self.reply(self.done("T-001", alias))
        self.assertEqual(self.db.get_task_status_map()["T-001"], "open")

    def test_duplicate_requires_distinct_open_unchanged_waiting_survivor(self):
        for n in range(1, 12):
            wait(self.remote, f"W-{n:03d}", f"Wait {n}")
        self.pull()
        self.items()
        with self.db.connect() as conn:
            conn.execute("DELETE FROM notes WHERE id='W-006'")
            conn.execute("UPDATE notes SET closed_at='user' WHERE id='W-008'")
        self.reply(self.dup("W-001", "W-002"), self.dup("W-002", "W-001"),
                   self.dup("W-003", "W-003"), self.dup("W-004", "W-006"), self.dup("W-005", "W-008"),
                   self.dup("W-007", "W-009"), {"id": "W-009", "verdict": "not_mine"},
                   self.dup("W-010", "W-011"))
        self.cli("push")
        self.assertEqual(self.open_notes(), {"W-001","W-002","W-003","W-004","W-005","W-007","W-011"})

    def test_guarded_duplicate_push_keeps_other_pair_and_new_subject_after_remote_close(self):
        for n in (2, 3, 4):
            wait(self.remote, f"W-00{n}", f"Wait {n}")
        self.pull()
        with self.db.connect() as conn:
            wait(conn, "W-001", "Newly extracted subject")
        self.items()
        self.reply(self.dup("W-001", "W-002"), self.dup("W-003", "W-004"))
        send = self.remote.transaction
        hit = []

        def interleave(stmts, guard=None, guard_args=()):
            if not hit and any("FROM notes WHERE closed_at IS NULL" in sql for sql, _ in stmts):
                self.remote.execute("UPDATE notes SET closed_at='website' WHERE id='W-002'")
                hit.append(True)
            return send(stmts, guard, guard_args)

        with patch.object(self.remote, "transaction", interleave):
            self.assertIn("kept open for review: W-001", self.cli("push"))
        self.assertTrue(hit)
        self.assertEqual(self.open_notes(), {"W-001", "W-004"})
        self.assertEqual(set(self.items()), {"W-001", "W-004"})  # Local/base reconciled too.
        self.cli("push")
        self.assertEqual(self.open_notes(), {"W-001", "W-004"})

    def test_new_survivor_precedes_new_subject_and_lost_ack_is_not_a_second_disposition(self):
        self.pull()
        with self.db.connect() as conn:
            wait(conn, "W-001", "First")
            wait(conn, "W-002", "Second")
        self.items()
        self.reply(self.dup("W-001", "W-002"))
        send = self.remote.transaction
        hit = []

        def lost(stmts, guard=None, guard_args=()):
            result = send(stmts, guard, guard_args)
            if not hit and any("FROM notes WHERE closed_at IS NULL" in sql for sql, _ in stmts):
                hit.append(True)
                raise ConnectionError("lost acknowledgment")
            return result

        with patch.object(snapshot, "CHUNK_STATEMENTS", 1), patch.object(self.remote, "transaction", lost):
            with self.assertRaises(ConnectionError):
                self.cli("push")
        self.assertTrue(hit)
        self.assertEqual(self.open_notes(), {"W-002"})
        self.remote.execute("UPDATE notes SET closed_at='user later' WHERE id='W-002'")
        self.cli("push")
        self.assertEqual(self.open_notes(), set())
        self.assertEqual(self.remote.execute("SELECT closed_at FROM notes WHERE id='W-002'"), [{"closed_at": "user later"}])

    def test_review_apply_does_not_race_inflight_manual_push(self):
        wait(self.remote, "W-001", "First")
        wait(self.remote, "W-002", "Second")
        self.pull()
        self.items()
        with snapshot.write_lock(manual.BASE), self.assertRaises(SystemExit):
            self.reply(self.dup("W-001", "W-002"))
        with self.db.connect() as conn:
            self.assertIsNone(conn.execute("SELECT closed_at FROM notes WHERE id='W-001'").fetchone()[0])
        self.reply(self.dup("W-001", "W-002"))
        self.cli("push")
        self.assertEqual(self.open_notes(), {"W-002"})

    def test_historical_meeting_and_reextracted_meeting_bind_the_actual_source(self):
        for i in (1, 2):
            add_task(self.remote, f"T-00{i}", "Publish turbine chart",
                     sources_json=json.dumps([f"transcript:meeting{i}"]), last_activity=stamp("12:00").replace("06-01", "06-10"))
        self.pull()
        for i in (1, 2):
            self.db.upsert_transcript(f"meeting{i}", "Engineering 2026/06/01", "2026-06-10T12:00:00Z", "transcript")
            self.db.save_transcript_extraction(f"meeting{i}", "summary: turbine chart")
        message(self.db, "gmail:early", "Turbine chart attached (same day)", stamp("20:00"), "Sam Doe")
        message(self.db, "gmail:actual", "Turbine chart attached (next day)", "2026-06-02T09:00:00Z", "Sam Doe")
        items = self.items()
        self.assertEqual([m["text"] for m in items["T-001"]["later"]], ["Turbine chart attached (next day)"])
        self.db.save_transcript_extraction("meeting2", "summary: different commitment at the same modifiedTime")
        self.reply(*(self.done(i, item["later"][0]["a"]) for i, item in items.items()))
        self.assertEqual(self.db.get_task_status_map(), {"T-001": "completed", "T-002": "open"})

    def test_filed_jira_needs_visible_later_creation_not_a_recent_edit_or_old_terminal_state(self):
        from connectors import jira
        for i, ref in enumerate(("ALP-1", "ALP-2", "ALP-3", "ALP-4"), 1):
            add_task(self.remote, f"T-00{i}", f"File a ticket for gasket torque {ref}",
                     refs_json=json.dumps([ref]), first_seen=stamp("10:00"))
        add_task(self.remote, "T-005", "Finish ALP-3", first_seen=stamp("10:00"))
        self.pull()
        created = ["2026-06-01T12:00:00.100+0000", "2026-06-01T10:00:00.000+0000",
                   "2026-05-01T12:00:00.000+0000", None]
        def request(url, _email, _token, body, _pacer):
            if url.endswith("myself"):
                return {"accountId": "owner"}
            self.assertIn("created", body["fields"])
            return {"isLast": True, "issues": [
                {"key": f"ALP-{i}", "fields": {"summary": f"Gasket torque tolerance {i}", "updated": "2026-06-03T12:00:00.000+0000",
                 "created": t, "reporter": {"accountId": "owner"}, "status": {"name": "Done", "statusCategory": {"name": "Done"}}}}
                for i, t in enumerate(created, 1)]}
        with patch.object(jira, "_jira_request", request):
            result = jira._sync_jira_target(self.db, base_url="https://jira.invalid", email="sam@example.invalid", api_token="offline",
                                            proj_keys=["ALP"], lookback_days=30)
        self.assertTrue(result["complete"])
        self.assertEqual(self.db.get_raw_item_payload("jira:ALP-1")["created"], created[0])
        items = self.items()
        self.assertTrue(any(s["ref"] == "ALP-1" and s.get("filed_at") for s in items["T-001"]["live_states"]))
        self.reply(*(self.done(f"T-00{i}", ref) for i, ref in enumerate(("ALP-1","ALP-2","ALP-3","ALP-4","ALP-3"), 1)))
        self.assertEqual(self.db.get_task_status_map(),
                         {"T-001": "completed", "T-002": "open", "T-003": "open", "T-004": "open", "T-005": "completed"})

    def test_observed_chat_edits_bound_normal_and_context_root_asks(self):
        from datetime import datetime, timezone
        from types import SimpleNamespace
        from connectors import chat

        def row(space, suffix, text, sender, minute, **extra):
            return {"name": f"spaces/{space}/messages/{suffix}", "text": text, "sender": {"displayName": sender},
                    "thread": {"name": f"spaces/{space}/threads/thread"}, "createTime": stamp(minute), **extra}

        normal = row("A", "ask", "Resize image", "Ana", "08:00", lastUpdateTime=stamp("11:00"))
        root = row("B", "ask", "Rotate dial", "Ana", "08:00", lastUpdateTime=stamp("11:00"))
        old = row("B", "old-answer", "Rotated", "Sam Doe", "09:00", threadReply=True)
        newer = row("B", "answer", "With the new setting", "Sam Doe", "12:00", threadReply=True)
        spaces = SimpleNamespace(list=lambda **_: SimpleNamespace(execute=lambda: {"spaces":[
            {"name": "spaces/" + s, "spaceType": "DIRECT_MESSAGE"} for s in ("A", "B")]}))
        def responses(parent, filter, **_):
            if parent == "spaces/A":
                return [normal, row("A", "old", "Resized", "Sam Doe", "09:00")]
            return [root] if filter.startswith("thread.name") else [old, newer]
        spaces.messages = lambda: SimpleNamespace(list=lambda **kw: SimpleNamespace(execute=lambda: {"messages": responses(**kw)}))
        service = SimpleNamespace(spaces=lambda: spaces)
        for i, msg in enumerate((normal, root), 1):
            add_task(self.remote, f"T-00{i}", msg["text"], sources_json=json.dumps(["chat:" + msg["name"]]))
        self.pull()
        config = {"chat": {"channels": {"work": ["Work"]}}}
        with patch.object(chat, "QuotaPacer", return_value=Mock()):
            chat.sync_chat(service, self.db, config, since_dt=datetime(2026, 6, 1, tzinfo=timezone.utc))
            # Previous normal writers used the real edit in the token without retaining the field.
            with self.db.connect() as conn:
                conn.execute("UPDATE raw_items SET processed=1,queued=0,exported_batch_id='saved', "
                             "payload_json=json_remove(payload_json,'$.edited_at') WHERE source_key=?", ("chat:" + normal["name"],))
            chat.sync_chat(service, self.db, config, since_dt=datetime(2026, 6, 1, tzinfo=timezone.utc))
        with self.db.connect() as conn:
            self.assertEqual(tuple(conn.execute("SELECT processed,queued,exported_batch_id FROM raw_items WHERE source_key=?",
                                                ("chat:" + normal["name"],)).fetchone()), (1, 0, "saved"))
        for msg in (normal, root):
            self.assertEqual(self.db.get_raw_item_payload("chat:" + msg["name"])["edited_at"], stamp("11:00"))
        items = self.items()
        self.assertEqual(items["T-001"]["later"], [])
        self.assertEqual([r["text"] for r in items["T-002"]["later"]], ["With the new setting"])
        self.reply(self.done("T-002", items["T-002"]["later"][0]["a"]))
        self.assertEqual(self.db.get_task_status_map(), {"T-001": "open", "T-002": "completed"})

    def test_distinct_promisors_and_separate_follow_up_are_not_done_by_association(self):
        ask = "chat:spaces/A/messages/ask"
        for i, title in enumerate(("Send release email about org/api#7", "Merge org/api#7"), 1):
            add_task(self.remote, f"T-00{i}", title, first_seen=stamp("08:00"))
        for i, title in enumerate(("PDF handout for org/api#7", "Merge org/api#7", "Await shipping", "Await shipping confirmation"), 1):
            wait(self.remote, f"W-00{i}", title, [ask] if i == 1 else [])
        self.remote.execute("UPDATE notes SET who='Bea' WHERE id='W-004'")
        self.pull()
        message(self.db, ask, "Please send the PDF handout for org/api#7.", stamp("08:00"), "Ana")
        self.db.upsert_raw_item(source_key="github:org/api#7", source_type="github", item_timestamp="2026-05-01T09:00:00Z",
                                modified_token="merged", payload={"repo": "org/api", "number": 7, "title": "Merge release", "live_state": "MERGED",
                                "my_review": "none", "author": "Ana"}, mark_unprocessed=False)
        self.items()
        self.reply(*(self.done(i, "org/api#7") for i in ("W-001", "W-002", "T-001", "T-002")), self.dup("W-003", "W-004"))
        self.cli("push")
        self.assertEqual(self.open_notes(), {"W-001", "W-003", "W-004"})
        self.assertEqual(self.db.get_task_status_map(), {"T-001": "open", "T-002": "completed"})

    def test_source_merge_invalidates_prepared_done_verdict_for_the_recipient(self):
        a, b = "chat:spaces/A/messages/first", "chat:spaces/B/messages/revised"
        for i, key in enumerate((a, b), 1):
            add_task(self.remote, f"T-00{i}", f"Design {i}", sources_json=json.dumps([key]))
        self.pull()
        message(self.db, a, "First version", stamp("08:00"), "Ana")
        message(self.db, "chat:spaces/A/messages/done", "Uploaded", stamp("09:00"), "Sam Doe")
        message(self.db, b, "Updated requirements", stamp("11:00"), "Ana")
        alias = self.items()["T-001"]["later"][0]["a"]
        self.reply(self.dup("T-002", "T-001"), self.done("T-001", alias))
        self.assertEqual(self.db.get_task_status_map(), {"T-001": "open", "T-002": "cancelled"})
