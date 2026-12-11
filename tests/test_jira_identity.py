"""Ordinary configured Jira sites, real collection/derivation, synthetic provider replies."""
from __future__ import annotations

import json
from contextlib import chdir, redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

import app
from connectors import jira
from core import about, jira_identity, page, review, structured
from core.db import WorkspaceDB
from jobs import snapshot
from test_briefing import Base
from test_hosted import workspace

A, B, KEY = "https://alpha.fixture.invalid", "https://bravo.fixture.invalid", "OPS-12"
A_REF, B_REF = (f"{site}/browse/{KEY}" for site in (A, B))


def target(site, project):
    return {"base_url": site, "email": "owner@example.invalid", "token": "offline", "project": project, "project_keys": ["OPS"]}


class JiraIdentity(Base):
    def setUp(self):
        super().setUp()
        self.config["jira"] = {"enabled": True, "site_scoped_identity": True, "targets": [target(A, "One"), target(B, "Two")]}
        self.states = {A: "To Do", B: "To Do"}
        self.extra = {}
        self.calls = []
        self.enterContext(patch.object(jira, "_jira_request", self.request))
        self.enterContext(patch.object(jira, "load_dotenv", None))

    def issue_for(self, site, key):
        state = self.states[site]
        return {"key": key, "fields": {
            "summary": ("Alpha" if site == A else "Bravo") + " gasket torque", "project": {"key": "OPS"},
            "status": {"name": state, "statusCategory": {"name": state}},
            "assignee": {"accountId": "owner", "displayName": "Sam Doe"}, "reporter": {"accountId": "owner"},
            "description": {"type": "paragraph", "content": [{"type": "text", "text": "Description " + site}]},
            "created": "2026-03-02T10:00:00+0600",
            "updated": "2026-03-03T10:00:00.125+0600" if site == A else "2026-03-03T10:00:00+06:00",
        }}

    def request(self, url, email, token, body, pacer):
        site = jira_identity.origin(url)
        method = urlsplit(url).path.split("/")[-1]
        self.calls.append((site, method, body))
        if method == "myself":
            return {"accountId": "owner"}
        if method == "bulkfetch":
            return {"issues": [self.issue_for(site, k) for k in body["issueIdsOrKeys"] if (site, k) in self.extra]}
        self.assertEqual(method, "jql")
        return {"issues": [self.issue_for(site, KEY)] if self.states[site] else [], "isLast": True}

    def collect(self):
        with redirect_stdout(StringIO()):
            fresh = app.run_all_syncs(self.db, self.config)
        structured.sync_structured(self.db, self.config, fresh)
        return fresh

    def add(self, tid, kind, title, ref, sources=()):
        with self.db.connect() as conn:
            conn.execute("INSERT INTO tasks(id,kind,title,refs_json,sources_json,created_at,updated_at,first_seen) "
                         "VALUES(?,?,?,?,?,'2026-03-01T00:00:00Z','2026-03-01T00:00:00Z','2026-03-01T00:00:00Z')",
                         (tid, kind, title, json.dumps([ref]), json.dumps(sources)))

    def test_opposing_states_restart_links_and_aliases(self):
        self.collect()
        a, b = [self.by_source("jira:" + ref) for ref in (A_REF, B_REF)]
        self.assertNotEqual(a["id"], b["id"])
        self.assertEqual((a["link"], a["refs"], b["link"], b["refs"]), (A_REF, [A_REF], B_REF, [B_REF]))
        ra, rb = sorted(self.db.get_raw_items(jira_identity.SCOPED), key=lambda r: r["source_key"])
        self.assertEqual((ra["thread_id"], rb["thread_id"]), (A_REF, B_REF))
        self.assertEqual((ra["item_timestamp"], rb["item_timestamp"]), ("2026-03-03T04:00:00.125000Z", "2026-03-03T04:00:00Z"))
        self.add("T-801", "qa", "Check Alpha", A_REF)
        self.add("T-802", "qa", "Check Bravo", B_REF)
        self.add("T-803", "qa", "Check ticket", KEY)
        # A real old extraction retained only the bare ref, but its source had the browse URL.
        ask = self.chat(707, f"Check [{KEY}]({B_REF})", processed=True)
        self.add("T-804", "qa", "Check task", KEY, [ask])
        self.states[A] = "Done"
        self.config["jira"]["targets"] = [target(B, "Two"), target("https://ALPHA.fixture.invalid:443/", "One")]
        self.db = WorkspaceDB(self.db.db_path, self.db.backup_dir)
        self.assertIn("jira", self.collect())
        self.assertEqual([self.db.get_task_status_map()[i] for i in (a["id"], b["id"], "T-801","T-802","T-803","T-804")],
                         ["completed", "open", "completed", "open", "open", "open"])
        self.assertEqual(len(self.db.get_raw_items(jira_identity.SCOPED)), 2)
        known = about.About(self.db, self.config)
        self.assertNotIn(KEY, known.items)
        self.assertEqual(known.block([KEY], 900), [])
        for ref in (A_REF, B_REF):
            item, = known.block([f"See [{KEY}]({ref})"], 900)
            self.assertEqual((item["ref"], item["about"]), (ref, "Description " + jira_identity.origin(ref)))
        self.assertIn(f"[{KEY}]({B_REF})", page.build(self.db, self.config)[0])

    def test_optional_reads_and_pr_joins_do_not_guess_shared_bare_key(self):
        self.pr(7, mine=True, ci_failing=True, title=f"{KEY} review")
        self.pr(8, mine=True, ci_failing=True, title=f"[{KEY}]({A_REF}) fix")
        self.chat(1, f"See OPS-21, [OPS-22]({B}/browse/OPS-22) and {A}/browse/OPS-23", processed=True)
        self.extra = {(B, "OPS-22"), (A, "OPS-23")}
        self.collect()
        structured.sync_structured(self.db, self.config, {"jira", "github"})
        self.assertEqual(self.by_source("jira:" + A_REF)["facts"]["prs"][0]["url"], "https://g/8")
        self.assertEqual(self.by_source("jira:" + B_REF)["facts"]["prs"], [])
        self.assertEqual(self.by_source("github:Org/api#7")["status"], "open")
        self.assertEqual([sorted(b["issueIdsOrKeys"]) for _, method, b in self.calls if method == "bulkfetch"],
                         [["OPS-23"], ["OPS-22"]])
        self.calls.clear()
        self.collect()
        self.assertFalse(any(method == "bulkfetch" for _, method, _ in self.calls))

    def test_explicit_filing_and_state_receipts_bind_only_the_named_site(self):
        self.states[A] = "Done"
        self.collect()
        for n, ref in enumerate((A_REF, B_REF, KEY), 1):
            self.add(f"T-90{n}", "task", f"Finish [{KEY}]({ref})" if n < 3 else f"Finish {ref}", ref)
            self.add(f"T-91{n}", "task", f"File a ticket for gasket torque {ref}", ref)
        [(prompt, batch)] = review.build(self.db, self.config, len, 10**9)
        self.assertIn(B_REF, prompt)
        self.assertEqual(set(batch["items"]["T-901"]["refs"]), {A_REF.lower()})
        self.assertEqual(batch["items"]["T-902"]["refs"], {})
        self.assertEqual(batch["items"]["T-903"]["refs"], {})
        self.assertEqual(set(batch["items"]["T-911"]["refs"]), {A_REF.lower()})
        self.assertEqual(set(batch["items"]["T-912"]["refs"]), {B_REF.lower()})
        self.assertEqual(batch["items"]["T-913"]["refs"], {})
        review.apply(self.db, self.config, json.dumps({"verdicts": [
            {"id": "T-901", "verdict": "done", "proof": A_REF},
            {"id": "T-902", "verdict": "done", "proof": A_REF},
            {"id": "T-912", "verdict": "done", "proof": A_REF}]}), batch)
        self.assertEqual([self.db.get_task_status_map()[i] for i in ("T-901","T-902","T-912")], ["completed","open","open"])

    def test_legacy_unique_user_closed_task_rebinds_without_reopening(self):
        self.config["jira"].update(site_scoped_identity=False, targets=[target("https://ALPHA.fixture.invalid:443/", "One")])
        self.collect()
        old = self.by_source("jira:" + KEY)
        tid = old["id"]
        with self.db.connect() as conn:
            conn.execute("UPDATE tasks SET title='My own wording',user_title=1,priority='low',user_priority=1 WHERE id=?", (tid,))
        self.db.close_tasks([tid])
        old_payload = self.db.get_raw_item_payload("jira:" + KEY)
        self.config["jira"].update(site_scoped_identity=True, targets=[target(A, "One")])
        self.collect()
        task = self.by_source("jira:" + A_REF)
        self.assertEqual((task["id"], task["title"], task["priority"], task["status"], task["closed_by"]),
                         (tid, "My own wording", "low", "completed", "me"))
        self.assertEqual(task["closed_token"], task["facts"]["token"])
        self.assertEqual(self.db.get_raw_item_payload("jira:" + KEY), old_payload)
        self.assertEqual(self.db.get_raw_items("jira"), [])
        self.assertEqual(len(self.db.get_tasks()), 1)
        self.collect()
        self.assertEqual(self.by_source("jira:" + A_REF)["status"], "completed")
        self.states[A] = "In Progress"
        self.collect()
        self.assertEqual(self.by_source("jira:" + A_REF)["status"], "open")

    def test_staged_preflight_and_permanent_quarantine(self):
        self.config["jira"].update(site_scoped_identity=False, targets=[target(A, "One")])
        self.assertIn("jira", self.collect())
        old = self.by_source("jira:" + KEY)
        self.config["jira"]["targets"].append(target(B, "Two"))
        self.calls.clear()
        self.assertNotIn("jira", self.collect())
        self.assertEqual(self.calls, [])
        self.assertIn("cutover", self.db.get_sync_value("source_error:jira"))
        self.config["jira"]["targets"].pop()
        self.db = WorkspaceDB(self.db.db_path, self.db.backup_dir)
        self.assertNotIn("jira", self.collect())  # Removing the other site proves nothing about old data.
        self.assertEqual(self.calls, [])
        self.config["jira"].update(site_scoped_identity=True, targets=[target(B, "Two"), target(A, "One")])
        self.states = {A: "", B: ""}
        self.collect()
        self.assertEqual(self.db.get_raw_items("jira"), [])
        self.assertEqual(self.db.get_raw_items(jira_identity.AMBIGUOUS)[0]["source_key"], "jira:" + KEY)
        self.config["jira"]["targets"] = [target(A, "One")]
        self.states[A] = "Done"
        self.collect()
        self.assertEqual(self.by_source("jira:" + KEY), old)
        self.assertNotIn(KEY, about.About(self.db, self.config).items)

    def test_snapshot_uses_remote_floor_and_ignores_standalone_config(self):
        remote = workspace(self.root)
        self.addCleanup(remote.conn.close)
        for floor, enabled in ((4, False), (5, True)):
            remote.execute("UPDATE meta SET value=? WHERE key='min_job_version'", (str(floor),))
            self.assertTrue(remote.execute("SELECT value FROM meta WHERE key='min_job_version'"))
            local = self.root / f"snapshot-{floor}.db"
            snapshot.download(remote, local, require_idle=True)
            db = WorkspaceDB(local, self.root / "snapshot-backups")
            self.assertEqual(jira_identity.scoped_format(db, self.config), enabled)
            self.assertEqual(remote.execute("SELECT value FROM meta WHERE key='min_job_version'")[0]["value"], str(floor))

    def test_unseen_or_unselected_link_never_falls_back_to_its_bare_label(self):
        self.config["jira"]["targets"] = [target(B, "Two")]
        self.states[B] = "Done"
        self.collect()
        ask = self.chat(32, f"Check [{KEY}]({A_REF}).")
        data = self.batch()[1].split("\nDATA\n")[1]
        self.assertNotIn("about", json.loads(data))
        self.add("T-981", "qa", "Check the ticket", KEY, [ask])
        self.add("T-982", "task", f"Finish [{KEY}]({A_REF})", KEY)
        self.collect()
        self.assertEqual(self.db.get_task_status_map()["T-981"], "open")
        [(prompt, manifest)] = review.build(self.db, self.config, len, 10**9)
        self.assertEqual(manifest["items"]["T-982"]["refs"], {})

    def test_explicit_task_dominates_shared_source_and_whole_meeting_cannot_bind_a_bare_ask(self):
        self.config["jira"]["targets"] = [target(B, "Two")]
        self.states[B] = "Done"
        self.collect()
        ask = self.chat(33, f"Check each: {A_REF} and {B_REF}.", processed=True)
        long_mail = "gmail:long"
        self.item("gmail", long_mail, {"body": "Background. " * 50 + A_REF, "from": "Ana"})
        self.db.upsert_transcript("meeting", "Daily", "2026-03-01T10:00:00Z", f"See {A_REF}")
        self.db.save_transcript_extraction("meeting", f"my_action_items: [{{task: 'Check {A_REF}'}}]")
        for n, src, ref in ((1,ask,A_REF),(2,ask,B_REF),(3,"transcript:meeting",KEY),(4,long_mail,KEY)):
            self.add(f"T-70{n}", "qa", f"Check {ref}", ref, [src])
            self.add(f"T-71{n}", "task", f"Finish {ref}", ref, [src])
        self.collect()
        self.assertEqual([self.db.get_task_status_map()[f"T-70{n}"] for n in range(1,5)],
                         ["open", "completed", "open", "open"])
        [(_, manifest)] = review.build(self.db, self.config, len, 10**9)
        self.assertEqual(set(manifest["items"]["T-712"]["refs"]), {B_REF.lower()})
        for n in (1,3,4):
            self.assertEqual(manifest["items"][f"T-71{n}"]["refs"], {})

    def test_hosted_refresh_then_saved_manual_review_apply_and_push(self):
        from jobs import manual, refresh
        from jobs.settings import validate
        from test_hosted import add_task

        remote = workspace(self.root)
        self.addCleanup(remote.conn.close)
        settings = validate({
            "user": {"name": "Sam Doe", "email": "sam@example.invalid", "timezone": "UTC"},
            **{s: {"enabled": False} for s in ("github", "calendar", "chat", "gmail", "drive_transcripts")},
            "jira": {"enabled": True},
            "projects": [{"name": n, "shorthand": n.upper(), "jira_site": site, "jira_project_keys": ["OPS"]}
                         for n, site in (("one", A),("two", B))],
        })
        remote.execute("INSERT INTO settings(id,version,data_json,updated_at) VALUES(1,1,?,'now')", (json.dumps(settings),))
        env = {"TURSO_DATABASE_URL": "https://test.invalid", "TURSO_AUTH_TOKEN": "offline",
               "JIRA_SITES_JSON": json.dumps({A:"fixture", B:"fixture"})}
        with patch.dict("os.environ", env, clear=True), patch.object(refresh, "Hrana", return_value=remote), \
                patch("jobs.discover.discover", return_value={}), redirect_stdout(StringIO()):
            self.assertEqual(refresh.main(), 0)
            self.assertEqual(self.calls, [])
            before = json.loads(remote.execute("SELECT sources_json FROM runs")[0]["sources_json"])
            self.assertIn("cutover", before["jira"]["detail"])
            self.assertEqual(remote.execute("SELECT value FROM meta WHERE key='min_job_version'"), [{"value":"4"}])
            # Simulate the explicitly coordinated maintenance step in an isolated fixture only.
            remote.transaction([("UPDATE meta SET value='5' WHERE key='min_job_version'", []),
                                ("INSERT OR REPLACE INTO meta(key,value) VALUES('snapshot_write_token','fixture-cutover')", [])])
            self.states[A] = "Done"
            for n, ref in enumerate((A_REF, B_REF, KEY), 1):
                add_task(remote, f"T-93{n}", f"Finish {ref}", refs_json=json.dumps([ref]))
            self.assertEqual(refresh.main(), 0)
            self.assertEqual(remote.execute("SELECT count(*) AS n FROM raw_items WHERE source_type='jira_issue'"), [{"n":2}])

        with chdir(self.root), patch.object(manual, "Platform", return_value=Mock(group_db=lambda _: remote)), \
                patch.object(manual, "control", return_value=Mock(execute=lambda *_: [{"db_url":"https://test.invalid"}])), \
                redirect_stdout(StringIO()):
            def cli(*args):
                with patch("sys.argv", ["jobs.manual", *args]):
                    manual.main()
            cli("pull", "sam@example.invalid")
            cli("review-next")
            batch = json.loads(manual.REVIEW_BATCH.read_text())
            self.assertEqual(set(batch["items"]["T-931"]["refs"]), {A_REF.lower()})
            self.assertEqual(batch["items"]["T-932"]["refs"], {})
            self.assertEqual(batch["items"]["T-933"]["refs"], {})
            Path("reply.json").write_text(json.dumps({"verdicts": [
                {"id": f"T-93{n}", "verdict": "done", "proof": A_REF} for n in range(1,4)]}))
            cli("review-apply", "reply.json")
            cli("push")
        self.assertEqual([r["status"] for r in remote.execute("SELECT status FROM tasks WHERE id IN ('T-931','T-932','T-933') ORDER BY id")],
                         ["completed","open","open"])

    def test_an_unsupported_board_link_is_not_a_bare_issue_ref(self):
        self.config["jira"]["targets"] = [target(B, "Two")]
        self.states[B] = "Done"
        self.collect()
        board = f"{A}/jira/software/boards/1?selectedIssue={KEY}"
        title = f"Finish [{KEY}]({board})"
        self.assertFalse(about.About(self.db, self.config).mentioned(title))
        ask = self.chat(81, title, processed=True)
        self.add("T-501", "qa", "Check ticket", KEY, [ask])
        self.add("T-502", "task", title, KEY)
        self.collect()
        self.assertEqual(self.db.get_task_status_map()["T-501"], "open")
        [(_, manifest)] = review.build(self.db, self.config, len, 10**9)
        self.assertEqual(manifest["items"]["T-502"]["refs"], {})

    def test_provider_offset_is_required(self):
        with self.assertRaises(ValueError):
            jira._to_utc("2026-03-01T01:02:03")
