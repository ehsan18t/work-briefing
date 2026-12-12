from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from connectors import github as gh
from core import extract, groups, localtime, models, page, ranking, structured, transcripts
from core.db import WorkspaceDB
from core.llm import HTTPStatusError, LLMClient, LLMResult

NOW = datetime.now(timezone.utc)
PR = "Org/api#7"


def iso(**delta) -> str:
    return (NOW + timedelta(**delta)).strftime("%Y-%m-%dT%H:%M:%SZ")


def day(n: int) -> str:
    return (datetime.fromisoformat(localtime.today()) + timedelta(days=n)).strftime("%Y-%m-%d")


def raw_config(root: Path) -> dict:
    return {
        "user": {"name": "Sam Doe", "email": "sam@example.com"},
        "projects": [{"name": "Alpha", "shorthand": "ALP"}],
        "storage": {"briefings_dir": str(root / "briefings"), "usage_file": str(root / "usage.json")},
        "chat": {"thread_context_messages": 3},
        "llm": {
            "profile": "p",
            "profiles": {"p": {"transcript": "a", "briefing": "a"}},
            "models": {"a": {
                "id": "model-a", "provider": "openai_compat",
                "limits": {"rpm": 5, "tpm": 250000, "rpd": 3},
                "chunk": {"input_tokens": 60000, "output_tokens": 30000},
            }},
        },
    }


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = raw_config(self.root)
        self.db = WorkspaceDB(self.root / "w.db", self.root / "backups")

    def chat(self, n, text, *, thread="t1", container="Team (SPACE)", when=None, sender="Ana", processed=False):
        key = f"chat:spaces/S/messages/{n}"
        self.db.upsert_raw_item(
            source_key=key, source_type="chat", thread_id=f"spaces/S/threads/{thread}",
            container=container, item_timestamp=when or iso(minutes=-60 + n), modified_token="1",
            payload={"text": text, "sender": sender, "channel_role": "work"},
            mark_unprocessed=not processed,
        )
        return key

    def item(self, kind, key, payload, token="1", when=None, thread=None):
        self.db.upsert_raw_item(
            source_key=key, source_type=kind, thread_id=thread, container="x",
            item_timestamp=when or iso(), modified_token=token, payload=payload, mark_unprocessed=False,
        )

    def issue(self, key="ALP-1", token="1", **over):
        p = {"key": key, "project": "ALP", "mine": True, "summary": "Fix login", "status": "To Do",
             "status_category": "To Do", "priority": "Medium", "assignee": "Sam", "due": None, "url": f"https://j/browse/{key}"}
        self.item("jira", f"jira:{key}", {**p, **over}, token)

    def pr(self, n=7, token="1", **over):
        p = {"repo": "Org/api", "number": n, "project": "ALP", "title": "Add cache", "author": "ana",
             "mine": False, "live_state": "OPEN", "my_review": "none", "url": f"https://g/{n}"}
        self.item("github", f"github:Org/api#{n}", {**p, **over}, token)

    def sync(self, *fresh):
        return structured.sync_structured(self.db, self.config, set(fresh or ("jira", "github", "calendar")))

    def by_source(self, sid):
        rows = self.db.get_tasks("source_id = ?", (sid,))
        return rows[0] if rows else None

    def batch(self):
        chunk = groups.next_chunk(groups.build_groups(self.db), 50000, 30000)
        return extract.fit_chunk(self.db, self.config, chunk, limit=60000, count_tokens=lambda t: len(t) // 4)

    def reply(self, batch_id, **sections):
        base = {s: [] for s in extract.SECTIONS}
        return json.dumps({"batch_id": batch_id, **base, "ignored": {}, **sections})

    def ask(self, **over):
        return {"kind": "task", "title": "Send the report", "asked_by": "Ana", "waiting": "", "due": None,
                "due_quote": "", "impact": "none", "refs": [], "project": "ALP", "evidence": ["c1"], **over}

    def add_task(self, **over):
        self.chat(900 + len(self.db.get_tasks()), "please do it", thread=f"x{len(self.db.get_tasks())}")
        batch_id, _ = self.batch()
        extract.apply(self.db, self.config, self.reply(batch_id, new_tasks=[self.ask(**over)]))
        return self.db.get_tasks()[-1]

    def task(self, **over):
        base = {"id": "T-1", "due_date": None, "facts": {}, "kind": "task", "waiting_on_me": "", "impact": "none",
                "source_id": None, "origin": "chat_dm", "last_activity": iso(), "created_at": iso(), "first_seen": iso()}
        return {**base, **over}

    def tier(self, **over):
        return ranking.rank(self.task(**over), ranking.DEFAULTS, localtime.today()).tier


class Models(Base):
    def test_profile_and_errors(self):
        self.assertEqual(models.load_profile(self.config)["briefing"].id, "model-a")
        with self.assertRaises(models.ConfigError):
            models.load_profile(self.config, "nope")
        self.config["llm"]["models"]["a"]["limits"]["rpd"] = 0
        with self.assertRaises(models.ConfigError):
            models.load_profile(self.config)

    def test_chunk_must_leave_room_for_a_retry(self):
        self.config["llm"]["models"]["a"]["chunk"]["input_tokens"] = 190000
        with self.assertRaises(models.ConfigError):
            models.load_profile(self.config)

    def test_pacer_limits_requests_and_tokens(self):
        clock = [0.0]
        waits = []

        def sleep(s):
            waits.append(s)
            clock[0] += s

        spec = models.load_profile(self.config)["briefing"]
        with mock.patch("builtins.print"):
            p = models.Pacer(spec, lambda: clock[0], sleep)
            for _ in range(4):
                p.acquire(10)
            self.assertEqual(waits, [])
            p.acquire(10)
            self.assertGreaterEqual(clock[0], 62)
            waits.clear()
            clock[0] += 100
            p.acquire(150000)
            p.acquire(100000)
            self.assertTrue(waits)

    def test_daily_count_resets_at_pacific_midnight_and_blocks(self):
        now = [datetime(2026, 1, 10, 7, 59, tzinfo=timezone.utc)]
        c = models.DailyCounter(self.root / "u.json", lambda: now[0])
        spec = models.load_profile(self.config)["briefing"]
        for _ in range(3):
            c.add(spec)
        with self.assertRaises(models.DailyLimitReached):
            c.add(spec)
        now[0] += timedelta(minutes=2)
        self.assertEqual(c.left(spec), 3)

    def client(self, *results):
        spec = models.load_profile(self.config)["briefing"]
        c = LLMClient(spec, models.DailyCounter(self.root / "u.json"))
        c._call = mock.Mock(side_effect=results)
        return c

    def test_daily_limit_is_not_retried(self):
        c = self.client(HTTPStatusError(429, "GenerateRequestsPerDayPerProject"))
        with self.assertRaises(models.DailyLimitReached):
            c.generate([("user", "x")], step="briefing")
        self.assertEqual(c._call.call_count, 1)

    def test_transient_error_is_retried_without_burning_quota(self):
        c = self.client(HTTPStatusError(503, "busy"), LLMResult("ok"))
        with mock.patch("time.sleep"), mock.patch("builtins.print"):
            self.assertEqual(c.generate([("user", "x")], step="briefing").text, "ok")
        self.assertEqual(c.counter.used(c.spec), 1)

    def test_exhausted_503_retries_do_not_burn_quota(self):
        c = self.client(
            HTTPStatusError(503, "busy"),
            HTTPStatusError(503, "busy"),
            HTTPStatusError(503, "busy"),
        )
        with mock.patch("time.sleep"), mock.patch("builtins.print"), self.assertRaises(RuntimeError):
            c.generate([("user", "x")], step="briefing", max_retries=2)
        self.assertEqual(c.counter.used(c.spec), 0)

    def test_error_text_with_500_is_not_transient(self):
        c = self.client(HTTPStatusError(400, "maximum is 500 items"))
        with self.assertRaises(RuntimeError):
            c.generate([("user", "x")], step="briefing")
        self.assertEqual(c._call.call_count, 1)


class Chunking(Base):
    def make(self, n, tokens, *, refs="", thread=None):
        return self.chat(n, refs + "x" * (tokens * 3), thread=thread or f"t{n}")

    def test_thread_is_one_group_across_days(self):
        self.chat(1, "a", when=iso(days=-3))
        self.chat(2, "b", when=iso(days=-1))
        self.assertEqual([len(g.items) for g in groups.build_groups(self.db)], [2])

    def test_dm_messages_form_sessions(self):
        for n, h in ((1, -30), (2, -29), (3, -2)):
            self.chat(n, "m", thread=f"d{n}", container="DIRECT_MESSAGE:abc", when=iso(hours=h))
        self.assertEqual(sorted(len(g.items) for g in groups.build_groups(self.db)), [1, 2])

    def test_every_item_in_exactly_one_chunk_and_no_split_that_fits(self):
        for n in range(40):
            self.make(n, 300 + 37 * (n % 9), thread=f"t{n // 3}")
        chunks = groups.plan_chunks(groups.build_groups(self.db), 4000, 30000)
        keys = [i.source_key for c in chunks for g in c.groups for i in g.items]
        self.assertEqual(len(keys), 40)
        self.assertEqual(len(set(keys)), 40)
        seen = [g.key for c in chunks for g in c.groups]
        self.assertEqual(len(seen), len(set(seen)))
        for c in chunks:
            self.assertLessEqual(sum(g.tokens for g in c.groups), 4000)

    def test_next_group_is_not_squeezed_in_out_of_order(self):
        for n, size in ((1, 600), (2, 600), (3, 10)):
            self.make(n, size)
        first = groups.plan_chunks(groups.build_groups(self.db), 1000, 30000)[0]
        self.assertEqual(len(first.keys), 1)

    def test_linked_groups_stay_together_up_to_the_share(self):
        for n, refs in ((1, "ALP-9 "), (2, ""), (3, "ALP-9 ")):
            self.make(n, 100, refs=refs)
        gs = groups.build_groups(self.db)
        self.assertEqual(sorted(len(c) for c in groups.build_clusters(gs, 1000)), [1, 2])
        self.assertEqual([len(c) for c in groups.build_clusters(gs, 150)], [1, 1, 1])

    def test_oversized_group_is_cut_between_messages(self):
        for n in range(6):
            self.make(n, 400, thread="big")
        chunks = groups.plan_chunks(groups.build_groups(self.db), 1500, 30000)
        self.assertGreater(len(chunks), 1)
        self.assertEqual(sum(len(c.keys) for c in chunks), 6)

    def test_single_item_over_budget_is_still_sent(self):
        self.make(1, 5000)
        self.assertEqual(len(groups.plan_chunks(groups.build_groups(self.db), 1000, 30000)), 1)

    def test_output_budget_closes_a_chunk(self):
        for n in range(10):
            self.make(n, 5)
        chunks = groups.plan_chunks(groups.build_groups(self.db), 50000, 5 * groups.OUTPUT_TOKENS_PER_ITEM)
        self.assertEqual([len(c.keys) for c in chunks], [5, 5])

    def test_context_has_thread_start(self):
        for n in range(6):
            self.chat(n, f"old {n}", processed=True)
        self.chat(50, "new")
        ctx = groups.context_before(self.db, groups.build_groups(self.db)[0], 3)
        self.assertEqual([c["text"] for c in ctx], ["old 0", "old 4", "old 5"])

    def test_exact_count_drops_whole_groups_only(self):
        for n in range(4):
            self.make(n, 50)
        chunk = groups.next_chunk(groups.build_groups(self.db), 50000, 30000)
        sizes = iter([999, 999, 10])
        bid, _ = extract.fit_chunk(self.db, self.config, chunk, limit=100, count_tokens=lambda t: next(sizes))
        self.assertEqual(len(extract.get_batch(self.db, bid)), 2)


class Structured(Base):
    def test_jira_opens_closes_and_reopens(self):
        self.issue()
        self.sync()
        tid = self.by_source("jira:ALP-1")["id"]
        self.issue(token="2", status="Done", status_category="Done")
        self.sync()
        self.assertEqual(self.by_source("jira:ALP-1")["status"], "completed")
        self.issue(token="3")
        self.sync()
        again = self.by_source("jira:ALP-1")
        self.assertEqual((again["status"], again["id"]), ("open", tid))

    def test_unassigned_ticket_closes(self):
        self.issue()
        self.sync()
        self.issue(token="2", mine=False)
        self.sync()
        self.assertEqual(self.by_source("jira:ALP-1")["outcome"], "no longer assigned to me")

    def test_ticket_in_qa_is_handed_off_until_a_pr_opens(self):
        self.issue(status="QA", status_category="In Progress")
        self.sync()
        rank = lambda: ranking.rank(self.by_source("jira:ALP-1"), ranking.DEFAULTS, localtime.today()).tier
        self.assertEqual(rank(), "handed_off")
        self.pr(mine=True, title="ALP-1 fix")
        self.sync()
        self.assertEqual(rank(), "week")

    def test_failed_source_changes_nothing(self):
        self.issue()
        self.sync()
        self.issue(token="2", status_category="Done")
        self.sync("github")
        self.assertEqual(self.by_source("jira:ALP-1")["status"], "open")

    def test_missing_item_is_not_evidence(self):
        self.issue()
        self.sync()
        with self.db.connect() as c:
            c.execute("DELETE FROM raw_items")
        self.sync()
        self.assertEqual(self.by_source("jira:ALP-1")["status"], "open")

    def test_dropped_item_returns_only_on_change(self):
        self.issue()
        self.sync()
        self.db.close_tasks([self.by_source("jira:ALP-1")["id"]], status="cancelled")
        self.sync()
        self.assertEqual(self.by_source("jira:ALP-1")["status"], "cancelled")
        self.issue(token="2", status="In Progress")
        self.sync()
        self.assertEqual(self.by_source("jira:ALP-1")["status"], "open")

    def test_review_lifecycle(self):
        self.pr(my_review="requested")
        self.sync()
        self.assertEqual(self.by_source(f"review:{PR}")["waiting_on_me"], "ana")
        self.pr(token="2", my_review="APPROVED")
        self.sync()
        self.assertEqual(self.by_source(f"review:{PR}")["outcome"], "I reviewed it")

    def close_review(self, **pr):
        self.pr(my_review="requested", my_request_at=iso(hours=-48), **pr)
        self.sync()
        tid = self.by_source(f"review:{PR}")["id"]
        self.db.close_tasks([tid])
        return tid

    def test_renaming_a_pr_does_not_reopen_a_review_i_closed(self):
        self.close_review()
        self.pr(token="2", my_review="requested", my_request_at=iso(hours=-48), title="Add cache, renamed",
                requested_reviewers=["sam", "lee"])
        self.sync()
        self.assertEqual(self.by_source(f"review:{PR}")["status"], "completed")

    def test_a_new_request_after_i_closed_it_reopens_the_review(self):
        self.close_review()
        self.pr(token="2", my_review="requested", my_request_at=iso(hours=1))
        self.sync()
        self.assertEqual(self.by_source(f"review:{PR}")["status"], "open")

    def test_without_request_evidence_a_closed_review_stays_closed(self):
        self.close_review()
        self.pr(token="2", my_review="requested", my_request_at="")
        self.sync()
        self.assertEqual(self.by_source(f"review:{PR}")["status"], "completed")

    def test_own_pr_only_with_a_problem_and_not_beside_its_ticket(self):
        self.pr(mine=True, author="sam")
        self.sync()
        self.assertIsNone(self.by_source(f"github:{PR}"))
        self.pr(token="2", mine=True, ci_failing=True)
        self.sync()
        self.assertEqual(self.by_source(f"github:{PR}")["facts"]["flags"], ["CI failing"])
        self.issue()
        self.pr(token="3", mine=True, ci_failing=True, title="ALP-1 add cache")
        self.sync()
        self.assertEqual(self.by_source(f"github:{PR}")["status"], "completed")
        self.assertEqual(self.by_source("jira:ALP-1")["facts"]["flags"], ["CI failing"])

    def event(self, n, hours, *, rsvp="needsAction", thread="series", **over):
        start = iso(hours=hours)
        p = {"title": "Sync", "status": "confirmed", "start": start, "end": iso(hours=hours + 1),
             "my_rsvp": rsvp, "has_call": True, "event_type": "default", "link": ""}
        self.item("calendar", f"calendar:p:{n}", {**p, **over}, f"{rsvp}{over}", start, thread)

    def test_rsvp_one_row_per_series_closed_by_answer(self):
        self.event(1, 5)
        self.event(2, 30)
        self.sync()
        self.assertEqual(len(self.db.get_tasks("kind = 'rsvp'")), 1)
        self.event(1, 5, rsvp="accepted")
        self.event(2, 30, rsvp="accepted")
        self.sync()
        self.assertEqual(self.by_source("rsvp:series")["status"], "completed")

    def test_no_rsvp_for_deadlines_markers_and_far_events(self):
        self.event(1, 5, thread="a", title="Code Freeze", has_call=False)
        self.event(2, 5, thread="b", event_type="workingLocation")
        self.event(3, 24 * 10, thread="c")
        self.sync()
        self.assertEqual(self.db.get_tasks(), [])

    def test_asked_review_closes_only_when_every_pr_is_done(self):
        self.add_task(kind="review", title="Review the cache change", refs=["Org/api#7", "Org/api#8"])
        self.pr(7, live_state="MERGED")
        self.pr(8)
        self.sync()
        self.assertEqual(self.db.get_tasks("source_id IS NULL")[0]["status"], "open")
        self.pr(8, token="2", live_state="MERGED")
        self.sync()
        self.assertEqual(self.db.get_tasks("source_id IS NULL")[0]["status"], "completed")

    def test_bare_number_in_title_blocks_auto_close(self):
        self.add_task(kind="review", title="Review #7 and #9", refs=["Org/api#7"])
        self.pr(7, live_state="MERGED")
        self.sync()
        self.assertEqual(self.db.get_tasks("source_id IS NULL")[0]["status"], "open")

    def test_sync_without_changes_leaves_no_backup(self):
        self.issue()
        self.sync()
        before = len(list((self.root / "backups").iterdir()))
        self.assertEqual(self.sync(), [])
        self.assertEqual(len(list((self.root / "backups").iterdir())), before)

    def test_review_state(self):
        def state(*names):
            got = [{"state": n, "user": {"login": "Me"}} for n in names]
            with mock.patch.object(gh, "_github_get", return_value=got):
                return gh._my_review_state("o/r", 1, "me", "", None)

        self.assertEqual(state("APPROVED", "COMMENTED"), "APPROVED")
        self.assertEqual(state("APPROVED", "CHANGES_REQUESTED"), "CHANGES_REQUESTED")
        self.assertEqual(state("DISMISSED"), "none")
        self.assertEqual(state("COMMENTED"), "COMMENTED")


class Replies(Base):
    def setUp(self):
        super().setUp()
        self.k1 = self.chat(1, "Please send the report by Friday 5 PM")
        self.k2 = self.chat(2, "ok thanks")
        self.id, self.prompt = self.batch()

    def apply(self, **sections):
        salvage = sections.pop("salvage", False)
        return extract.apply(self.db, self.config, self.reply(self.id, **sections), salvage=salvage)

    def rejected(self, needle, **sections):
        with self.assertRaises(extract.PatchError) as e:
            self.apply(**sections)
        self.assertIn(needle, str(e.exception))
        self.assertEqual(self.db.get_tasks(), [])

    REST = {"chatter": ["c2"]}

    def test_valid_reply(self):
        due = {"due": "2026-12-04T17:00", "due_quote": "by Friday 5 PM"}
        r = self.apply(new_tasks=[self.ask(**due)], ignored=self.REST)
        t = self.db.get_tasks()[0]
        self.assertEqual((t["due_date"], t["sources"], r.unprocessed), ("2026-12-04T17:00", [self.k1], 0))
        self.assertTrue(t["link"].startswith("https://chat.google.com/room/S/t1"))
        self.assertEqual(groups.build_groups(self.db), [])

    def test_missing_alias(self):
        self.rejected("c2", new_tasks=[self.ask()])

    def test_invented_alias(self):
        self.rejected("c9", new_tasks=[self.ask(evidence=["c1", "c9"])], ignored=self.REST)

    def test_due_without_quote(self):
        self.rejected("due_quote", new_tasks=[self.ask(due="2026-12-04")], ignored=self.REST)

    def test_due_with_invented_quote(self):
        self.rejected("due_quote", new_tasks=[self.ask(due="2026-12-04", due_quote="by Monday")], ignored=self.REST)

    def test_bad_due_format(self):
        self.rejected("due must be", new_tasks=[self.ask(due="Friday", due_quote="by Friday")], ignored=self.REST)

    def test_unknown_task_and_reason(self):
        self.rejected("unknown task id", updates=[{"id": "T-99", "evidence": ["c1"]}], ignored=self.REST)
        self.rejected("unknown reason", new_tasks=[self.ask()], ignored={"boring": ["c2"]})

    def test_no_json_wrong_shapes_and_unknown_batch(self):
        for text in ("sorry", "{bad", "[]", '{"batch_id": "B-x"}', "{}"):
            with self.assertRaises(extract.PatchError):
                extract.apply(self.db, self.config, text)
        self.rejected("must be", new_tasks={"a": 1}, ignored=self.REST)
        self.rejected("must be", new_tasks=["x"], ignored=["c1"])

    def test_fenced_reply_is_accepted(self):
        text = "Here:\n```json\n" + self.reply(self.id, new_tasks=[self.ask()], ignored=self.REST) + "\n```"
        extract.apply(self.db, self.config, text)
        self.assertEqual(len(self.db.get_tasks()), 1)

    def test_batch_cannot_be_applied_twice(self):
        self.apply(new_tasks=[self.ask()], ignored=self.REST)
        with self.assertRaises(extract.PatchError):
            self.apply(new_tasks=[self.ask()], ignored=self.REST)

    def test_salvage_keeps_valid_part_and_leaves_rest_pending(self):
        self.apply(salvage=True, new_tasks=[self.ask(due="2026-12-04", due_quote="invented")])
        self.assertIsNone(self.db.get_tasks()[0]["due_date"])
        self.assertEqual([i.source_key for g in groups.build_groups(self.db) for i in g.items], [self.k2])

    def test_undo(self):
        self.apply(new_tasks=[self.ask()], ignored=self.REST)
        self.db.restore_latest_backup()
        self.assertEqual(self.db.get_tasks(), [])
        self.assertEqual(len(groups.build_groups(self.db)[0].items), 2)

    def test_edited_message_updates_its_task(self):
        self.apply(new_tasks=[self.ask()], ignored=self.REST)
        self.db.upsert_raw_item(
            source_key=self.k1, source_type="chat", item_timestamp=iso(), modified_token="2",
            payload={"text": "Please send the report today", "sender": "Ana"}, thread_id="t", container="Team (SPACE)",
        )
        self.id, _ = self.batch()
        self.apply(new_tasks=[self.ask(title="Send report today")])
        self.assertEqual(len(self.db.get_tasks()), 1)

    def test_same_qa_ticket_from_two_channels_is_one_task(self):
        self.apply(new_tasks=[self.ask(kind="qa", refs=["ALP-5"])], ignored=self.REST)
        self.chat(3, "QA on ALP-5?", thread="other")
        self.id, _ = self.batch()
        self.apply(new_tasks=[self.ask(kind="qa", refs=["ALP-5"], title="Test ALP-5")])
        self.assertEqual(len(self.db.get_tasks()), 1)

    def test_resolve_reopen_and_code_rows_protected(self):
        self.apply(new_tasks=[self.ask()], ignored=self.REST)
        tid = self.db.get_tasks()[0]["id"]
        self.chat(3, "done, sent", sender="Sam Doe")
        self.id, prompt = self.batch()
        self.assertIn('"from":"me"', prompt)
        self.apply(resolved=[{"id": tid, "outcome": "done", "reason": "sent", "evidence": ["c1"]}])
        self.assertEqual(self.db.get_tasks()[0]["status"], "completed")
        self.chat(4, "please redo it")
        self.id, _ = self.batch()
        self.apply(reopened=[{"id": tid, "evidence": ["c1"]}])
        self.assertEqual(self.db.get_tasks()[0]["status"], "open")
        self.issue()
        self.sync()
        code = self.by_source("jira:ALP-1")["id"]
        self.chat(5, "done")
        self.id, _ = self.batch()
        with self.assertRaises(extract.PatchError):
            self.apply(resolved=[{"id": code, "outcome": "done", "reason": "x", "evidence": ["c1"]}])

    def test_notes(self):
        self.apply(
            fyi=[{"type": "learning", "title": "Good talk", "url": "https://v/1", "evidence": ["c1"]}],
            waiting_on_others=[{"who": "Ana", "what": "API keys", "evidence": ["c2"]}],
        )
        with self.db.connect() as c:
            ids = [r["id"] for r in c.execute("SELECT id FROM notes ORDER BY id")]
        self.assertEqual(ids, ["L-001", "W-001"])

    def test_info_is_kept_as_a_note_not_a_task(self):
        self.apply(fyi=[{"type": "info", "title": "Staging now resets nightly", "url": "", "evidence": ["c1", "c2"]}])
        with self.db.connect() as c:
            rows = [dict(r) for r in c.execute("SELECT id, type FROM notes")]
        self.assertEqual(rows, [{"id": "I-001", "type": "info"}])
        self.assertEqual(self.db.get_tasks(), [])

    def test_bad_note_url_is_not_linked(self):
        self.apply(fyi=[{"type": "learning", "title": "x", "url": "javascript:1", "evidence": ["c1", "c2"]}])
        with self.db.connect() as c:
            self.assertNotIn("javascript", c.execute("SELECT link FROM notes").fetchone()["link"])

    def test_mentions_are_resolved(self):
        self.db.set_sync_value("chat_users", json.dumps({"users/1": "Sam Doe", "users/2": "Ana"}))
        self.chat(9, "<users/1> ask <users/2> or <users/3>", thread="m")
        _, prompt = self.batch()
        self.assertIn("@me ask @Ana or @someone", prompt)


class Ranking(Base):
    def test_tiers(self):
        for want, over in (
            ("now", {"due_date": day(0)}), ("now", {"due_date": day(1)}), ("now", {"due_date": day(-14)}),
            ("stale", {"due_date": day(-15)}), ("now", {"impact": "production"}), ("now", {"impact": "release"}),
            ("today", {"waiting_on_me": "Ana"}), ("today", {"facts": {"flags": ["CI failing"]}}),
            ("today", {"impact": "blocks"}), ("today", {"facts": {"priority": "Highest"}}),
            ("week", {"due_date": day(7)}), ("later", {"due_date": day(8)}),
            ("week", {"facts": {"category": "In Progress"}}), ("week", {"kind": "qa"}),
            ("week", {"origin": "meeting"}), ("later", {}), ("later", {"facts": {"priority": "High"}}),
            ("stale", {"last_activity": iso(days=-22)}), ("stale", {"last_activity": iso(days=-22), "impact": "production"}),
            ("later", {"last_activity": iso(days=-22), "source_id": "jira:X"}),
            ("today", {"kind": "rsvp", "due_date": day(1)}), ("week", {"kind": "rsvp", "due_date": day(5)}),
        ):
            with self.subTest(over):
                self.assertEqual(self.tier(**over), want)

    def test_order_within_a_tier(self):
        tasks = [self.task(id=i, **o) for i, o in (
            ("a", {"due_date": day(1)}), ("b", {"due_date": day(-3)}), ("c", {"due_date": day(0)}), ("d", {"impact": "production"}),
        )]
        got = [r.task["id"] for r in ranking.rank_all(tasks, self.config)["now"]]
        self.assertEqual(got, ["b", "c", "a", "d"])

    def test_unknown_setting(self):
        with self.assertRaises(ValueError):
            ranking.settings({"ranking": {"nowmax": 1}})


class Page(Base):
    def render(self):
        return page.render(self.db, self.config)

    def edit(self, change):
        path = self.root / "briefings" / "LATEST.md"
        path.write_text(change(path.read_text(encoding="utf-8")), encoding="utf-8")
        return page.apply_feedback(self.db)

    def status(self, tid):
        return self.db.get_task_status_map()[tid]

    def three(self):
        ids = [self.add_task(title=f"Task {c} \\[x] *b*")["id"] for c in "ABC"]
        self.render()
        return ids

    def drop_line(self, *ids):
        def change(text):
            return "\n".join(l for l in text.splitlines() if not any(l.endswith(i) for i in ids))
        return change

    def test_untouched_page_changes_nothing(self):
        self.three()
        self.assertEqual(page.apply_feedback(self.db), [])
        self.assertEqual(self.edit(lambda t: t.replace("\n", "\r\n")), [])

    def test_tick(self):
        a, b, _ = self.three()
        self.edit(lambda t: "\n".join(l.replace("[ ]", "[x]") if l.endswith(a) else l for l in t.splitlines()))
        self.assertEqual((self.status(a), self.status(b)), ("completed", "open"))

    def test_deleted_line_drops(self):
        a, b, _ = self.three()
        self.edit(self.drop_line(a))
        self.assertEqual((self.status(a), self.status(b)), ("cancelled", "open"))

    def test_emptied_or_gutted_page_drops_nothing(self):
        a, b, c = self.three()
        for change in (lambda t: "", self.drop_line(a, b)):
            self.render()
            self.edit(change)
            self.assertEqual({self.status(i) for i in (a, b, c)}, {"open"})

    def test_malformed_line_is_not_a_deletion(self):
        a, *_ = self.three()
        self.edit(lambda t: t.replace(f" · {a}", f" {a} (asked Ana)"))
        self.assertEqual(self.status(a), "open")

    def test_reordered_lines(self):
        ids = self.three()
        self.edit(lambda t: "\n".join(reversed(t.splitlines())))
        self.assertEqual({self.status(i) for i in ids}, {"open"})

    def test_title_edit_survives_rerender(self):
        a, *_ = self.three()
        self.edit(lambda t: t.replace("Task A", "Better [name]"))
        self.assertEqual(self.db.get_tasks("id = ?", (a,))[0]["title"], "Better [name] [x] *b*".replace(" [x]", " \\[x]"))
        self.render()
        self.assertEqual(page.apply_feedback(self.db), [])

    def test_new_date_on_stale_item(self):
        t = self.add_task()
        with self.db.connect() as c:
            c.execute("UPDATE tasks SET due_date = ?", (day(-40),))
        self.render()
        text = (self.root / "briefings" / "LATEST.md").read_text(encoding="utf-8")
        self.assertIn("## Still relevant?", text)
        shown = page.short_day(day(-40), weekday=False)
        self.edit(lambda x: x.replace(f"due {shown}", f"due {day(3)}"))
        self.assertEqual(self.db.get_tasks()[0]["due_date"], day(3))

    def test_unreadable_date_is_reported(self):
        self.add_task()
        with self.db.connect() as c:
            c.execute("UPDATE tasks SET due_date = ?", (day(-40),))
        self.render()
        shown = page.short_day(day(-40), weekday=False)
        log = self.edit(lambda x: x.replace(f"due {shown}", "due whenever"))
        self.assertIn("is not a date", log[0])

    def test_dates(self):
        for text, want in (("5 Dec", "2026-12-05"), ("Mon 7 Dec", "2026-12-07"), ("3 Jan", "2027-01-03"),
                           ("2026-12-09", "2026-12-09"), ("Dec 8", "2026-12-08"), ("soon", None)):
            self.assertEqual(page.parse_date(text, "2026-11-30"), want)

    def test_undo_then_rerender_does_not_reapply(self):
        a, *_ = self.three()
        self.edit(self.drop_line(a))
        self.db.restore_latest_backup()
        self.render()
        self.assertEqual(page.apply_feedback(self.db), [])
        self.assertEqual(self.status(a), "open")

    def test_ticket_title_is_live(self):
        self.issue()
        self.sync()
        self.render()
        self.edit(lambda t: t.replace("Fix login", "Mine"))
        self.assertEqual(self.by_source("jira:ALP-1")["title"], "Fix login")

    def test_note_tick_and_fyi_expiry(self):
        self.chat(1, "x")
        bid, _ = self.batch()
        extract.apply(self.db, self.config, self.reply(bid, fyi=[{"type": "announcement", "title": "Move", "evidence": ["c1"]}]))
        self.render()
        self.edit(lambda t: t.replace("[ ] **Move**", "[x] **Move**"))
        self.assertNotIn("Move", self.render().read_text(encoding="utf-8"))
        with self.db.connect() as c:
            c.execute("UPDATE notes SET closed_at = NULL, first_seen = ?", (iso(days=-4),))
        self.assertNotIn("Move", self.render().read_text(encoding="utf-8"))

    def test_caps_grouping_and_failed_source(self):
        for n in range(4):
            self.pr(n, my_review="requested", title=f"Change {n}")
        self.sync()
        for _ in range(7):
            self.add_task(impact="production")
        self.db.set_sync_value("source_error:github", "HTTP 401")
        text = self.render().read_text(encoding="utf-8")
        self.assertIn("**4 reviews for ana**", text)
        self.assertIn("<summary>2 more</summary>", text)
        self.assertIn("**Github couldn't be read** · HTTP 401", text)
        self.assertNotIn("—", text)

    def test_schedule(self):
        local = localtime.to_local(iso())
        start = local.replace(hour=16, minute=0, second=0, microsecond=0)
        self.item("calendar", "calendar:p:1", {"title": "Standup", "status": "confirmed", "my_rsvp": "accepted",
                  "start": start.isoformat(), "end": (start + timedelta(minutes=15)).isoformat()}, when=iso())
        self.item("calendar", "calendar:p:2", {"title": "Office", "status": "confirmed", "start": day(0), "end": day(1),
                  "event_type": "workingLocation"}, when=iso())
        text = self.render().read_text(encoding="utf-8")
        self.assertIn("4:00 PM-4:15 PM | Standup", text)
        self.assertNotIn("Office", text)

    def test_render_is_stable(self):
        self.three()
        with mock.patch.object(page, "clock", return_value="9:00 AM"):
            self.assertEqual(page.build(self.db, self.config), page.build(self.db, self.config))


class Transcripts(Base):
    def test_split_at_speakers_with_overlap_and_no_loss(self):
        lines = [f"Ana: line {n} " + "x" * 60 if n % 2 == 0 else f"more {n} " + "y" * 60 for n in range(60)]
        parts = transcripts.split_transcript("\n".join(lines), 400)
        self.assertGreater(len(parts), 2)
        self.assertEqual(set(lines), {l for p in parts for l in p.splitlines()})
        self.assertTrue(all(groups.estimate_tokens(p) <= 450 for p in parts))

    def test_merge_removes_overlap_duplicates(self):
        target = {"file_id": "F", "title": "T", "modified_time": "2026-01-05T10:00:00Z", "raw_markdown": "Ana: hi\n" * 200}
        reply = ('```yaml\nfile_id: "F"\nsummary: "s"\ndecisions: []\nwaiting_on_others: []\nopen_questions: []\n'
                 'my_action_items:\n  - task: "a"\n    quote: "Ana: a"\n```')
        out = transcripts.extract_transcript(target, {}, max_tokens=200, retries=0, generate=lambda m: reply)
        self.assertEqual(out.count("task: a"), 1)

    def test_wrong_file_id_and_no_yaml(self):
        for text in ('```yaml\nfile_id: "X"\n```', "I cannot"):
            with self.assertRaises(transcripts.TranscriptError):
                transcripts.parse_extraction(text, "F")


class Migration(unittest.TestCase):
    def test_old_tasks_are_kept(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = WorkspaceDB(root / "w.db", root / "b")
            with db.connect() as c:
                for column in ("kind", "source_id", "link", "refs_json", "waiting_on_me", "impact", "due_quote", "first_seen",
                               "last_activity", "user_title", "facts_json", "closed_by", "closed_token"):
                    if column == "source_id":
                        c.execute("DROP INDEX idx_tasks_source_id")
                    c.execute(f"ALTER TABLE tasks DROP COLUMN {column}")
                c.execute("INSERT INTO raw_items VALUES ('chat:1','chat','t','c','2026-01-02T00:00:00Z','1','{}',1,NULL,'x',1)")
                c.execute("INSERT INTO tasks(id,title,category,sources_json,created_at,updated_at) "
                          "VALUES('T-001','Old','pr_review','[\"chat:1\"]','2026-02-01','2026-02-01')")
            t = WorkspaceDB(root / "w.db", root / "b").get_tasks()[0]
            self.assertEqual((t["title"], t["kind"], t["last_activity"]), ("Old", "review", "2026-01-02T00:00:00Z"))


class PriorityAndReviewUpgrades(Base):
    def test_user_priority_lock_preserved_across_structured_and_ai_updates(self):
        self.issue("ALP-77", summary="Fix auth", priority="High")
        self.sync()
        t = self.db.get_tasks()[0]
        self.assertEqual(t["priority"], "high")
        with self.db.connect() as c:
            c.execute("UPDATE tasks SET priority = 'low', user_priority = 1 WHERE id = ?", (t["id"],))
        self.issue("ALP-77", token="2", summary="Fix auth", priority="Highest")
        self.sync()
        t2 = self.db.get_tasks()[0]
        self.assertEqual(t2["priority"], "low")
        self.assertTrue(t2["user_priority"])

        # AI update also respects user_priority lock
        self.chat(1, "Please check ALP-77 soon", sender="Ana")
        bid, _ = self.batch()
        extract.apply(
            self.db,
            self.config,
            self.reply(bid, updates=[{"id": t["id"], "priority": "urgent", "evidence": ["c1"]}]),
        )
        self.assertEqual(self.db.get_tasks()[0]["priority"], "low")

    def test_re_review_and_open_info_resolution(self):
        self.pr(10, my_review="requested", title="Followup PR", re_review=True, prior_review="CHANGES_REQUESTED")
        self.pr(11, my_review="requested", title="Fresh PR")
        self.sync()
        ranked = ranking.rank_all(self.db.get_active_tasks(), self.config)["today"]
        self.assertEqual(ranked[0].task["title"], "Followup PR")
        self.assertEqual(ranked[0].reason, "follow-up review")
        self.assertEqual(ranked[1].reason, "review requested")

        # Open info note can be retired in resolved
        self.chat(2, "Staging is down right now", sender="Ana")
        bid, _ = self.batch()
        extract.apply(
            self.db,
            self.config,
            self.reply(bid, fyi=[{"type": "info", "title": "Staging is down", "evidence": ["c1"]}]),
        )
        with self.db.connect() as c:
            note_id = c.execute("SELECT id FROM notes WHERE type = 'info'").fetchone()[0]
        self.chat(3, "Staging is back up now", sender="Ana", when=iso(hours=1))
        bid2, prompt2 = self.batch()
        self.assertIn(note_id, prompt2)
        extract.apply(
            self.db,
            self.config,
            self.reply(bid2, resolved=[{"id": note_id, "outcome": "done", "reason": "back up", "evidence": ["c1"]}]),
        )
        with self.db.connect() as c:
            closed_at = c.execute("SELECT closed_at FROM notes WHERE id = ?", (note_id,)).fetchone()[0]
        self.assertIsNotNone(closed_at)

    def test_cc_and_casual_dm_do_not_require_answer(self):
        self.db.set_sync_value("chat_users_cache", json.dumps({"users/1": "Sam"}))
        self.db.upsert_raw_item(
            source_key="chat:s/1", source_type="chat", thread_id="t1", container="Work",
            item_timestamp=iso(minutes=-10), modified_token="1",
            payload={"text": "Launching tomorrow. cc. <users/1>", "sender": "Ana", "channel_role": "work"},
        )
        self.db.upsert_raw_item(
            source_key="chat:dm/2", source_type="chat", thread_id="t2", container="spaces/dm1 (DIRECT_MESSAGE)",
            item_timestamp=iso(minutes=-5), modified_token="1",
            payload={"text": "Thanks a lot for helping out today", "sender": "Ana", "channel_role": "dm"},
        )
        self.db.upsert_raw_item(
            source_key="chat:dm/3", source_type="chat", thread_id="t3", container="spaces/dm1 (DIRECT_MESSAGE)",
            item_timestamp=iso(minutes=-2), modified_token="1",
            payload={"text": "Can you check the staging deploy?", "sender": "Ana", "channel_role": "dm"},
        )
        bid, prompt = self.batch()
        with self.db.connect() as c:
            needs = json.loads(c.execute("SELECT needs_json FROM batches WHERE id = ?", (bid,)).fetchone()[0])
        self.assertEqual(len(needs), 1)
        self.assertIn("Can you check", prompt)

    def test_review_closes_filed_ticket_and_waiting_delivery(self):
        from core import review

        self.chat(4, "Please create a Jira ticket for invoice timeout bug", sender="Ana", when=iso(days=-2))
        bid, _ = self.batch()
        extract.apply(
            self.db,
            self.config,
            self.reply(
                bid,
                new_tasks=[{"kind": "task", "title": "Create Jira ticket for invoice timeout bug", "asked_by": "Ana", "impact": "none", "project": "ALP", "evidence": ["c1"]}],
            ),
        )
        tid = self.db.get_active_tasks()[0]["id"]
        self.issue("ALP-901", summary="Invoice timeout bug in billing", reporter="Sam", reported_by_me=True, mine=False, created=iso(days=-1))
        batches = review.build(self.db, self.config, groups.estimate_tokens, 20000)
        prompt, batch = batches[0]
        self.assertIn("ALP-901", prompt)
        verdict = json.dumps({"verdicts": [{"id": tid, "verdict": "done", "proof": "ALP-901", "duplicate_of": "", "due_applies": True, "impact": "none", "still_waiting": False, "why": "filed ALP-901"}]})
        review.apply(self.db, self.config, verdict, batch)
        self.assertEqual(self.db.get_tasks()[0]["status"], "completed")


if __name__ == "__main__":
    unittest.main()
