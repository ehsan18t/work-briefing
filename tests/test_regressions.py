from __future__ import annotations

import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app
from core import extract, groups, models, page, ranking, review, transcripts
from core.db import WorkspaceDB
from core.llm import LLMResult
from test_briefing import Base, day, iso, localtime


class Extraction(Base):
    def meeting(self, when="2026-11-30T10:00:00Z", text="a"):
        self.db.upsert_transcript("F", "Sync", when, "raw")
        self.db.save_transcript_extraction("F", text)

    def apply(self, batch_id, salvage=False, **sections):
        return extract.apply(self.db, self.config, self.reply(batch_id, **sections), salvage=salvage)

    def titles(self, where="1=1"):
        return sorted(t["title"] for t in self.db.get_tasks(where))

    def test_running_meeting_doc_adds_new_asks(self):
        self.meeting()
        self.apply(self.batch()[0], new_tasks=[self.ask(title="One", evidence=["m1"])])
        self.meeting("2026-12-01T10:00:00Z", "b")
        self.apply(self.batch()[0], new_tasks=[self.ask(title=t, evidence=["m1"]) for t in ("One", "Two", "Three")])
        self.assertEqual(self.titles(), ["One", "Three", "Two"])

    def test_second_ask_in_an_edited_message(self):
        key = self.chat(1, "a")
        self.apply(self.batch()[0], new_tasks=[self.ask(title="One")])
        self.edit_message(key, "a and b")
        self.apply(self.batch()[0], new_tasks=[self.ask(title="One"), self.ask(title="Two")])
        self.assertEqual(self.titles(), ["One", "Two"])

    def edit_message(self, key, text, token="2"):
        self.db.upsert_raw_item(source_key=key, source_type="chat", item_timestamp=iso(), modified_token=token,
                                payload={"text": text, "sender": "Ana"}, thread_id="t", container="Team (SPACE)")

    def test_ask_matching_a_closed_task_is_new(self):
        key = self.chat(1, "a")
        self.apply(self.batch()[0], new_tasks=[self.ask(title="One")])
        self.db.close_tasks(["T-001"])
        self.edit_message(key, "b")
        self.apply(self.batch()[0], new_tasks=[self.ask(title="Two")])
        self.assertEqual(self.titles("status = 'open'"), ["Two"])

    def test_update_of_a_closed_task_is_rejected(self):
        self.add_task()
        self.db.close_tasks(["T-001"])
        self.chat(1, "again")
        with self.assertRaisesRegex(extract.PatchError, "Use reopened"):
            self.apply(self.batch()[0], updates=[{"id": "T-001", "evidence": ["c1"]}])

    def test_salvage_keeps_evidence_of_rejected_entries_pending(self):
        key = self.chat(1, "a")
        self.apply(self.batch()[0], salvage=True, new_tasks=[self.ask(kind="bad")], ignored={"chatter": ["c1"]})
        self.assertEqual([i.source_key for g in groups.build_groups(self.db) for i in g.items], [key])

    def test_stale_export_does_not_hide_an_edit(self):
        key = self.chat(1, "a")
        bid, _ = self.batch()
        self.edit_message(key, "edited")
        self.apply(bid, ignored={"chatter": ["c1"]})
        self.assertEqual(len(groups.build_groups(self.db)), 1)

    def test_stale_export_does_not_bundle_a_newer_doc(self):
        self.meeting()
        bid, _ = self.batch()
        self.db.upsert_transcript("F", "Sync", "2026-12-02T10:00:00Z", "new")
        with self.assertRaisesRegex(extract.PatchError, "Re-export"):
            self.apply(bid, ignored={"handled": ["m1"]})
        self.assertEqual(len(self.db.get_pending_transcripts()), 1)

    def test_two_people_can_promise_the_same_thing(self):
        self.chat(1, "a")
        both = [{"who": w, "what": "API keys", "evidence": ["c1"]} for w in ("Ana", "Bob", "Ana")]
        self.assertEqual(self.apply(self.batch()[0], waiting_on_others=both).notes, 2)

    def test_same_shared_url_is_one_note(self):
        self.chat(1, "a")
        fyi = [{"type": "learning", "title": t, "url": "https://v/1", "evidence": ["c1"]} for t in "ab"]
        self.assertEqual(self.apply(self.batch()[0], fyi=fyi).notes, 1)

    def test_repeated_announcement_is_shown_again(self):
        for n in (1, 2):
            self.chat(n, "freeze", thread=f"t{n}")
            got = self.apply(self.batch()[0], fyi=[{"type": "announcement", "title": "Freeze", "evidence": ["c1"]}])
            self.assertEqual(got.notes, 1)

    def test_old_announcement_processed_late_is_shown(self):
        self.chat(1, "x", when=iso(days=-6))
        self.apply(self.batch()[0], fyi=[{"type": "announcement", "title": "Moved", "evidence": ["c1"]}])
        self.assertIn("Moved", page.build(self.db, self.config)[0])

    def test_same_refs_twice_in_one_reply(self):
        for n in (1, 2):
            self.chat(n, "x", thread=f"t{n}")
        asks = [self.ask(kind="qa", refs=["ALP-5"], title=f"QA {n}", evidence=[f"c{n}"]) for n in (1, 2)]
        self.apply(self.batch()[0], new_tasks=asks)
        self.assertEqual([len(t["sources"]) for t in self.db.get_tasks()], [2])

    def test_wrong_types_are_errors_not_crashes(self):
        self.chat(1, "x")
        bid, _ = self.batch()
        for bad in (
            {"new_tasks": [self.ask(evidence=5)]}, {"new_tasks": [self.ask(refs=5, kind="x")]},
            {"ignored": {"chatter": [{}]}}, {"updates": [{"id": ["T"], "evidence": ["c1"]}]},
        ):
            with self.subTest(bad), self.assertRaises(extract.PatchError):
                self.apply(bid, **bad)
        self.apply(bid, salvage=True, ignored={"chatter": [{}]})

    def test_distinct_items_with_the_same_quote_survive(self):
        items = [{"task": t, "quote": "Sam: sure, will do"} for t in "ab"]
        base = {k: [] for k in transcripts.LIST_FIELDS} | {"file_id": "F", "my_action_items": items}
        for parts in ([base], [base, base]):
            self.assertEqual(len(transcripts.merge_extractions(parts)["my_action_items"]), 2)

    def test_impossible_yaml_date(self):
        with self.assertRaises(transcripts.TranscriptError):
            transcripts.parse_extraction('```yaml\nfile_id: "F"\nmeeting_date: 2026-02-30\n```')

    def test_failing_transcript_does_not_stop_the_others(self):
        for f in "AB":
            self.db.upsert_transcript(f, f, iso(), "Ana: hi")
        good = ('```yaml\nfile_id: "B"\nsummary: "Greetings only."\ndecisions: []\n'
                'my_action_items: []\nwaiting_on_others: []\nopen_questions: []\n```')
        client = SimpleNamespace(
            spec=models.load_profile(self.config)["transcript"],
            generate=mock.Mock(side_effect=[LLMResult("not valid yaml"), LLMResult(good)]),
        )
        self.config["storage"]["extracted_dir"] = str(self.root / "x")
        with mock.patch("builtins.print"):
            app.extract_pending_transcripts(self.db.get_pending_transcripts(), self.config, self.db, client, 0)
        self.assertEqual(len(self.db.get_pending_transcripts()), 1)

    def test_paid_reply_is_kept_when_the_retry_hits_the_limit(self):
        for n in (1, 2):
            self.chat(n, "x")
        bid, prompt = self.batch()
        client = SimpleNamespace(generate=mock.Mock(side_effect=[
            LLMResult(self.reply(bid, new_tasks=[self.ask()])), models.DailyLimitReached("x")]))
        with mock.patch("builtins.print"), self.assertRaises(models.DailyLimitReached):
            app.process_chunk(prompt, self.config, self.db, client, 2)
        self.assertEqual(len(self.db.get_tasks()), 1)


class Addressed(Base):
    def setUp(self):
        super().setUp()
        self.db.set_sync_value("chat_users", '{"users/1": "Sam Doe"}')
        self.chat(1, "<users/1> please switch the runner back")
        self.chat(2, "Done, switched", sender="Sam Doe")
        self.id, self.prompt = self.batch()

    def apply(self, salvage=False, **sections):
        return extract.apply(self.db, self.config, self.reply(self.id, **sections), salvage=salvage)

    def dismiss(self, **over):
        return self.apply(dismissed=[{"a": "c1", "why": "done", "proof": "c2", **over}], ignored={"handled": ["c2"]})

    def test_mention_cannot_be_ignored_in_bulk(self):
        self.assertEqual(self.prompt.split("DATA", 1)[1].count("must_answer"), 1)
        for salvage in (False, True):
            with self.subTest(salvage=salvage):
                if salvage:
                    self.apply(True, ignored={"handled": ["c1", "c2"]})
                else:
                    with self.assertRaisesRegex(extract.PatchError, "addressed to me"):
                        self.apply(ignored={"handled": ["c1", "c2"]})
        left = [i.text for g in groups.build_groups(self.db) for i in g.items]
        self.assertEqual(left, ["<users/1> please switch the runner back"])

    def test_done_needs_proof(self):
        for proof in ("", "c1", "c9", "he did it", "ALP-9"):
            with self.subTest(proof), self.assertRaisesRegex(extract.PatchError, "needs proof"):
                self.dismiss(proof=proof)
        self.assertEqual(self.dismiss().unprocessed, 0)

    def test_tracked_by_code_needs_a_known_item(self):
        with self.assertRaisesRegex(extract.PatchError, "tracked_by_code"):
            self.dismiss(why="tracked_by_code", proof="ALP-1")
        self.issue()
        self.issue("ALP-2", mine=False)
        with self.assertRaisesRegex(extract.PatchError, "tracked_by_code"):
            self.dismiss(why="tracked_by_code", proof="ALP-2")
        self.assertEqual(self.dismiss(why="tracked_by_code", proof="ALP-1").unprocessed, 0)

    def test_meeting_is_finished_only_with_every_statement(self):
        self.apply(new_tasks=[self.ask()], ignored={"handled": ["c2"]})
        text = "summary: s\nmy_action_items:\n- task: a\n- task: b\n"
        self.db.upsert_transcript("F", "Sync", iso(), "raw")
        self.db.save_transcript_extraction("F", text)
        self.id, _ = self.batch()
        self.apply(True, new_tasks=[self.ask(evidence=["m2"])], ignored={"handled": ["m1"]})
        self.assertEqual(len(groups.build_groups(self.db)), 1)

    def test_freeze_with_a_call_link_is_a_deadline(self):
        from core.structured import is_deadline_event
        p = {"start": iso(), "end": iso(hours=1), "has_call": True}
        self.assertTrue(is_deadline_event({**p, "title": "Code Freeze"}))
        self.assertFalse(is_deadline_event({**p, "title": "Release planning"}))


class Review(Base):
    def setUp(self):
        super().setUp()
        self.a = self.add_task(title="Send the recording", waiting="Ana", impact="release")["id"]
        self.b = self.add_task(title="Share recording")["id"]
        self.chat(1, "here is the recording", sender="Sam Doe", thread="x0", when=iso(hours=20))
        (_, self.batch_info), = review.build(self.db, self.config, len, 10**9)
        self.mine = self.alias_of(1)

    def alias_of(self, n):
        return next(a for a, s in self.batch_info["items"][self.a]["messages"].items() if s[0] == f"chat:spaces/S/messages/{n}")

    def apply(self, **v):
        import json
        base = {"id": self.a, "verdict": "keep", "proof": "", "due_applies": True, "impact": "release",
                "still_waiting": True, "why": "x"}
        return review.apply(self.db, self.config, json.dumps({"verdicts": [{**base, **v}]}), self.batch_info)

    def get(self, tid=None):
        return self.db.get_tasks("id = ?", (tid or self.a,))[0]

    def test_done_needs_a_later_message_or_a_finished_ref(self):
        self.apply(verdict="done", proof="trust me")
        t = self.get()
        self.assertEqual(t["status"], "open")
        self.assertEqual(ranking.rank(t, ranking.DEFAULTS, localtime.today()).tier, "stale")
        self.pr(live_state="OPEN")
        self.apply(verdict="done", proof="Org/api#7")
        self.assertEqual(self.get()["status"], "open")
        self.apply(verdict="done", proof=self.mine)
        self.assertEqual(self.get()["status"], "completed")

    def test_undo(self):
        self.apply(verdict="done", proof=self.mine)
        self.assertEqual(self.get()["status"], "completed")
        self.db.restore_latest_backup()
        self.assertEqual(self.get()["status"], "open")

    def test_an_opinion_never_closes_work(self):
        for verdict in ("past_event", "maybe_done", "not_mine"):
            self.apply(verdict=verdict)
            self.assertEqual(self.get()["status"], "open")
            self.assertIn("doubt", self.get()["facts"])
        self.apply(verdict="keep")
        self.assertNotIn("doubt", self.get()["facts"])

    def test_someone_elses_message_is_not_proof(self):
        self.chat(2, "I sent the recording", sender="Ana", thread="x0", when=iso(hours=21))
        (_, self.batch_info), = review.build(self.db, self.config, len, 10**9)
        self.apply(verdict="done", proof=self.alias_of(2))
        self.assertEqual(self.get()["status"], "open")

    def test_dropped_connection_is_retried(self):
        from core.llm import LLMClient
        TransportError = type("TransportError", (Exception,), {})
        ReadError = type("ReadError", (TransportError,), {})
        c = LLMClient(models.load_profile(self.config)["briefing"], models.DailyCounter(self.root / "u.json"))
        c._call = mock.Mock(side_effect=[ReadError("10054"), LLMResult("ok")])
        with mock.patch("time.sleep"), mock.patch("builtins.print"):
            self.assertEqual(c.generate([("user", "x")], step="briefing").text, "ok")

    def test_duplicate_merges_and_never_closes_both(self):
        import json
        both = [{"id": x, "verdict": "duplicate", "duplicate_of": y} for x, y in ((self.a, self.b), (self.b, self.a))]
        review.apply(self.db, self.config, json.dumps({"verdicts": both}), self.batch_info)
        self.assertEqual((self.get()["status"], self.get(self.b)["status"]), ("cancelled", "open"))
        self.assertEqual(len(self.get(self.b)["sources"]), 2)

    def test_facts_are_only_lowered(self):
        self.apply(impact="none", still_waiting=False)
        self.assertEqual((self.get()["impact"], self.get()["waiting_on_me"]), ("none", ""))
        self.apply(impact="production")
        self.assertEqual(self.get()["impact"], "none")

    def test_foreign_ids_tickets_and_garbage_change_nothing(self):
        self.issue()
        self.sync()
        ticket = self.by_source("jira:ALP-1")["id"]
        for v in ({"id": ticket, "verdict": "done", "proof": self.mine}, {"id": "T-999"}, {"verdict": "explode"}, {"id": ["x"]}):
            with self.subTest(v):
                self.apply(**{"impact": "release", **v}) if v.get("id") != ["x"] else None
        self.assertEqual(self.by_source("jira:ALP-1")["status"], "open")

    def test_items_are_split_over_several_prompts_with_their_own_proofs(self):
        parts = review.build(self.db, self.config, len, 10)
        self.assertEqual([p["ids"] for _, p in parts], [[self.a], [self.b]])
        for text, info in parts:
            for alias in info["items"][info["ids"][0]]["messages"]:
                self.assertIn(f'"{alias}"', text)


class Followups(Base):
    def test_a_broadcast_cannot_date_an_unrelated_task(self):
        tid = self.add_task(title="Deliver the admin roles presentation")["id"]
        for text, dated in (("Anything you need from me, get it done by today", False),
                            ("The admin roles slides must be ready by today", True)):
            self.chat(1 + dated, text, thread=f"n{dated}", container="Team (SPACE)")
            bid, _ = self.batch()
            update = [{"id": tid, "due": day(0), "due_quote": "by today", "impact": "release", "evidence": ["c1"]}]
            run = lambda: extract.apply(self.db, self.config, self.reply(bid, updates=update))
            if dated:
                run()
            else:
                with self.assertRaisesRegex(extract.PatchError, "does not name"):
                    run()
                extract.apply(self.db, self.config, self.reply(bid, ignored={"chatter": ["c1"]}))
            self.assertEqual(self.db.get_tasks()[0]["due_date"], day(0) if dated else None)

    def test_unanswered_mention_waits_and_its_today_is_a_deadline(self):
        import json
        self.db.set_sync_value("chat_users", '{"users/1": "Sam Doe"}')
        self.chat(1, "<users/1> can you do it today please", thread="a")
        self.chat(2, "<users/1> did you see the requests we got today?", thread="b")
        bid, _ = self.batch()
        extract.apply(self.db, self.config, self.reply(
            bid, new_tasks=[self.ask(title="Switch runner"), self.ask(title="Answer Ana", evidence=["c2"])]))
        a, b = self.db.get_tasks()
        self.assertEqual((a["waiting_on_me"], a["due_date"]), ("Ana", localtime.local_day(iso(minutes=-59))))
        self.assertEqual((b["waiting_on_me"], b["due_date"]), ("Ana", None))
        (_, info), = review.build(self.db, self.config, len, 10**9)
        verdict = {"id": a["id"], "verdict": "past_event", "due_applies": False, "still_waiting": False}
        review.apply(self.db, self.config, json.dumps({"verdicts": [verdict]}), info)
        t = self.db.get_tasks()[0]
        self.assertEqual((t["waiting_on_me"], t["due_date"], t["facts"].get("doubt")), ("Ana", a["due_date"], None))
        self.chat(3, "on it", thread="a", sender="Sam Doe")
        review.apply(self.db, self.config, json.dumps({"verdicts": [verdict]}), info)
        self.assertEqual(self.db.get_tasks()[0]["waiting_on_me"], "")

    def test_my_own_request_is_not_my_task(self):
        self.chat(1, "please check the proposal", sender="Sam Doe")
        self.chat(2, "ok, today", sender="Ana")
        bid, _ = self.batch()
        with self.assertRaisesRegex(extract.PatchError, "one asking"):
            extract.apply(self.db, self.config, self.reply(bid, new_tasks=[self.ask(kind="review", evidence=["c1", "c2"])]))
        extract.apply(self.db, self.config, self.reply(bid, new_tasks=[self.ask(kind="task", evidence=["c1", "c2"])]))

    def test_meeting_promises_count_only_when_they_name_me(self):
        text = "summary: s\nwaiting_on_others:\n- owner: Ana\n  item: call the client\n- owner: Bob\n  item: send Sam the keys\n"
        self.db.upsert_transcript("F", "Sync", iso(), "raw")
        self.db.save_transcript_extraction("F", text)
        self.config["user"]["aliases"] = ["Samuel"]
        self.config["user"]["name"] = "Samy Doe"
        self.config["user"]["aliases"] = ["Keys"]
        bid, _ = self.batch()
        waits = [{"who": w, "what": w, "evidence": [a]} for w, a in (("Ana", "m2"), ("Bob", "m3"))]
        report = extract.apply(self.db, self.config, self.reply(bid, waiting_on_others=waits, ignored={"not_mine": ["m1"]}))
        self.assertEqual((report.notes, report.unprocessed), (1, 0))

    def test_broadcast_request_needs_an_answer(self):
        self.chat(1, "Hello guys, please identify what depends on me today")
        self.chat(2, "guys, lunch?")
        _, prompt = self.batch()
        self.assertEqual(prompt.split("DATA", 1)[1].count("must_answer"), 1)

    def test_unrelated_finished_ticket_is_not_proof(self):
        import json
        self.issue("ALP-7", status="Done", status_category="Done")
        for refs, want in ([], "open"), (["ALP-7"], "completed"):
            tid = self.add_task(title="Check the card " + " ".join(refs), refs=refs)["id"]
            info = next(i for _, i in review.build(self.db, self.config, len, 10**9) if tid in i["ids"])
            verdict = {"id": tid, "verdict": "done", "proof": "ALP-7"}
            review.apply(self.db, self.config, json.dumps({"verdicts": [verdict]}), info)
            self.assertEqual(self.db.get_task_status_map()[tid], want)

    def test_ticket_in_qa_stays_folded_when_someone_asks_about_it(self):
        self.issue(status="QA", status_category="In Progress")
        self.sync()
        t = self.by_source("jira:ALP-1") | {"waiting_on_me": "Ana"}
        self.assertEqual(ranking.rank(t, ranking.DEFAULTS, localtime.today()).tier, "handed_off")


class Sync(Base):
    def test_ai_update_on_a_ticket_survives_sync(self):
        self.issue()
        self.sync()
        tid = self.by_source("jira:ALP-1")["id"]
        self.chat(1, "need ALP-1 by Friday")
        bid, _ = self.batch()
        extract.apply(self.db, self.config, self.reply(bid, updates=[
            {"id": tid, "waiting": "Ana", "due": day(3), "due_quote": "by Friday", "evidence": ["c1"]}]))
        self.sync()
        t = self.by_source("jira:ALP-1")
        self.assertEqual((t["waiting_on_me"], t["due_date"]), ("Ana", day(3)))

    def test_dropped_series_does_not_return_each_week(self):
        start = datetime.now(timezone.utc) + timedelta(hours=5)
        for n in (0, 1):
            when = (start + timedelta(days=n)).strftime("%Y-%m-%dT%H:%M:%SZ")
            p = {"title": "Weekly", "status": "confirmed", "start": when, "end": when[:-4] + "59Z",
                 "my_rsvp": "needsAction", "has_call": True}
            self.item("calendar", f"calendar:p:{n}", p, when=when, thread="series")
        self.sync()
        self.db.close_tasks([self.by_source("rsvp:series")["id"]], status="cancelled")
        with self.db.connect() as c:
            c.execute("DELETE FROM raw_items WHERE source_key = 'calendar:p:0'")
        self.sync()
        self.assertEqual(self.by_source("rsvp:series")["status"], "cancelled")

    def test_failing_pr_is_shown_when_jira_is_down(self):
        self.issue()
        self.pr(mine=True, ci_failing=True, title="ALP-1 x")
        self.sync("github")
        self.assertEqual(self.by_source("github:Org/api#7")["status"], "open")


class Edits(Base):
    def setUp(self):
        super().setUp()
        self.path = self.root / "briefings" / "LATEST.md"

    def make(self, **over):
        t = self.add_task(title=over.pop("title", "Send report"))
        for k, v in over.items():
            with self.db.connect() as c:
                c.execute(f"UPDATE tasks SET {k} = ? WHERE id = ?", (v, t["id"]))
        page.render(self.db, self.config)
        return t["id"]

    def line(self, tid):
        return next(l for l in self.path.read_text(encoding="utf-8").splitlines() if l.endswith(tid))

    def edit(self, old, new):
        text = self.path.read_text(encoding="utf-8")
        self.assertIn(old, text)
        self.path.write_text(text.replace(old, new), encoding="utf-8")
        return page.apply_feedback(self.db)

    def get(self, tid):
        return self.db.get_tasks("id = ?", (tid,))[0]

    def test_unbolded_title_changes_nothing_and_warns(self):
        tid = self.make(due_date=day(0))
        log = self.edit("**Send report**", "Send report final")
        self.assertEqual(self.get(tid)["title"], "Send report")
        self.assertIn("bold", log[0])

    def test_due_inside_a_title(self):
        for title in ("Ship · due Fri 4 Dec · beta", "due diligence report"):
            with self.subTest(title):
                tid = self.make(title=title, due_date=day(5))
                shown = page.short_day(day(5))
                line = self.line(tid)
                head, tail = line.rsplit(f"due {shown}", 1)
                self.edit(line, f"{head}due {day(9)}{tail}")
                self.assertEqual((self.get(tid)["due_date"], self.get(tid)["title"]), (day(9), title))

    def test_title_edited_to_look_like_a_date(self):
        tid = self.make(due_date=day(5))
        self.edit("**Send report**", "**due Fri 11 Dec**")
        self.assertEqual((self.get(tid)["title"], self.get(tid)["due_date"]), ("due Fri 11 Dec", day(5)))

    def test_date_edits_on_every_tier(self):
        soon = page.short_day(day(6))
        for due, old, new, want in (
            (day(0), "**due today**", "**due tomorrow**", day(1)),
            (day(-3), "**overdue 3d**", f"due {soon}", day(6)),
            (day(-3), "**overdue 3d**", "**tomorrow**", day(1)),
            (day(5) + "T17:00", f"due {page.short_day(day(5))} 5:00 PM", f"due {soon} 5:30 PM", day(6) + "T17:30"),
            (day(20), f"due {page.short_day(day(20))}", f"due {soon} {day(6)[:4]}", day(6)),
            (None, "· TASK ·", f"· TASK · due {soon} ·", day(6)),
        ):
            with self.subTest(old=old, new=new):
                tid = self.make(due_date=due)
                line = self.line(tid)
                self.assertIn(old, line)
                self.edit(line, line.replace(old, new))
                self.assertEqual(self.get(tid)["due_date"], want)

    def test_edits_are_not_applied_again_without_a_render(self):
        tid = self.make()
        self.make(title="Other")
        self.edit(self.line(tid), self.line(tid).replace("[ ]", "[x]"))
        with self.db.connect() as c:
            c.execute("UPDATE tasks SET status = 'open' WHERE id = ?", (tid,))
        self.edit("**Other**", "**Other two**")
        self.assertEqual(self.get(tid)["status"], "open")
        self.assertEqual(self.edit("## Schedule", "## My schedule"), [])

    def test_ignored_edits_are_reported(self):
        self.issue()
        self.sync()
        page.render(self.db, self.config)
        self.assertIn("edit ignored", self.edit("**Fix login**", "**Mine**")[0])

    def test_id_mentioned_elsewhere_is_reported(self):
        tid = self.make()
        self.make(title=f"After {tid}")
        log = self.edit(self.line(tid) + "\n", "")
        self.assertIn("not recognised", log[0])

    def test_date_written_by_me_beats_a_message(self):
        tid = self.make(due_date=day(5))
        self.edit(f"due {page.short_day(day(5))}", f"due {day(9)}")
        self.chat(1, "send the report by Monday")
        bid, _ = self.batch()
        extract.apply(self.db, self.config, self.reply(bid, updates=[
            {"id": tid, "due": day(2), "due_quote": "by Monday", "evidence": ["c1"]}]))
        self.assertEqual(self.get(tid)["due_date"], day(9))

    def test_failed_page_write_is_not_read_as_an_edit(self):
        tid = self.make()
        real = Path.write_text

        def write(path, *a, **k):
            if path.name == "LATEST.md":
                raise PermissionError
            return real(path, *a, **k)

        with self.db.connect() as c:
            c.execute("UPDATE tasks SET title = 'Renamed' WHERE id = ?", (tid,))
        with mock.patch.object(Path, "write_text", write), self.assertRaises(PermissionError):
            page.render(self.db, self.config)
        page.apply_feedback(self.db)
        self.assertFalse(self.get(tid)["user_title"])

    def test_close_then_undo_keeps_page_edit(self):
        a, b = self.make(title="A one"), self.make(title="B one")
        text = self.path.read_text(encoding="utf-8")
        self.path.write_text(text.replace("**B one**", "**B two**"), encoding="utf-8")
        args = SimpleNamespace(all_suggested=False, task_ids=[a], cancel=False, outcome="x")
        with mock.patch("builtins.print"):
            app.cmd_close(args, self.config, self.db)
            app.cmd_undo(args, self.config, self.db)
        self.assertEqual((self.get(a)["status"], self.get(b)["title"]), ("open", "B two"))


class Upgrade(Base):
    def old_database(self):
        with self.db.connect() as c:
            c.execute("DROP INDEX idx_tasks_source_id")
            for column in ("kind", "source_id", "link", "refs_json", "waiting_on_me", "impact", "due_quote", "first_seen",
                           "last_activity", "user_title", "facts_json", "closed_by", "closed_token"):
                c.execute(f"ALTER TABLE tasks DROP COLUMN {column}")
            for name in ("notes", "pages", "batches"):
                c.execute(f"DROP TABLE {name}")
            c.execute("INSERT INTO tasks(id,title,category,due_date,sources_json,created_at,updated_at) VALUES"
                      "('T-001','Old','action','end of sprint','[\"jira:ALP-1\"]','2026-02-01','2026-02-01')")
            c.execute("UPDATE sync_state SET value = '2' WHERE key = 'next_task_seq'")

    def test_free_text_due_duplicates_and_backup(self):
        self.old_database()
        db = self.db = WorkspaceDB(self.root / "w.db", self.root / "backups")
        self.assertTrue(list((self.root / "backups").glob("*pre-migration*")))
        page.render(db, self.config)
        self.assertIn("end of sprint", db.get_tasks()[0]["notes"])
        self.issue()
        self.sync()
        self.assertEqual([t["id"] for t in db.get_tasks()], ["T-001"])

    def test_undo_to_a_backup_from_before_the_upgrade(self):
        self.old_database()
        backup = self.root / "backups" / "old.db"
        import shutil
        shutil.copy(self.root / "w.db", backup)
        db = WorkspaceDB(self.root / "w.db", self.root / "backups")
        with db.connect() as c:
            db.log_undo_point(c, "B-old", backup, {})
        db.restore_latest_backup()
        page.render(db, self.config)
        self.assertEqual(db.get_tasks()[0]["title"], "Old")


class Run(Base):
    def test_auto_with_fake_model_end_to_end(self):
        self.config["storage"] |= {"transcripts_dir": str(self.root / "t"), "extracted_dir": str(self.root / "x")}
        for n in range(6):
            self.chat(n, f"message {n} " + "x" * 300, thread=f"t{n}")

        def generate(messages, **_):
            import json
            if "\nDATA\n" in messages[0][1] and '"items"' in messages[0][1].split("\nDATA\n", 1)[1]:
                return LLMResult('{"verdicts": []}')
            data = json.loads(messages[0][1].split("\nDATA\n", 1)[1])
            found = [m["a"] for g in data["groups"] for m in g["messages"]]
            return LLMResult(self.reply(data["batch_id"], new_tasks=[self.ask(title=f"Ask {found[0]}")],
                                        ignored={"chatter": found[1:]}))

        args = SimpleNamespace(profile=None, no_sync=True, dry_run=False, skip_transcripts=False,
                               max_transcripts=None, from_date=None, to_date=None)
        client = SimpleNamespace(spec=models.load_profile(self.config)["briefing"], generate=generate,
                                 count_tokens=groups.estimate_tokens)
        with mock.patch("builtins.print"), mock.patch("core.llm.LLMClient", return_value=client):
            app.cmd_auto(SimpleNamespace(**{**vars(args), "dry_run": True}), self.config, self.db)
            self.assertFalse((self.root / "briefings").exists())
            app.cmd_auto(args, self.config, self.db)
        self.assertEqual(groups.build_groups(self.db), [])
        self.assertIn("Ask c1", (self.root / "briefings" / "LATEST.md").read_text(encoding="utf-8"))

    def test_page_is_written_even_when_a_run_fails(self):
        self.config["storage"] |= {"transcripts_dir": str(self.root / "t")}
        args = SimpleNamespace(profile=None, no_sync=True, dry_run=False, skip_transcripts=False,
                               max_transcripts=None, from_date="2026-13-99", to_date=None)
        with mock.patch("builtins.print"), self.assertRaises(ValueError):
            app.cmd_auto(args, self.config, self.db)
        self.assertTrue((self.root / "briefings" / "LATEST.md").exists())


class IngestionAndPromptFixes(Base):
    def test_forwarded_email_body_is_not_stripped(self):
        from connectors.gmail import _strip_quoted_replies

        fwd = "________________________________\nFrom: Vendor\nSent: Sun\nTo: Team\n\nAction Required by 15 December."
        self.assertIn("Action Required by 15 December", _strip_quoted_replies(fwd, is_forward=True))
        self.assertIn("Action Required by 15 December", _strip_quoted_replies(fwd, is_forward=False))

    def test_noise_emails_are_filtered_while_real_mentions_and_reviews_survive(self):
        from connectors.gmail import _is_noise_email

        opts = dict(skip_calendar=True, skip_gemini_notes=True, skip_jira_updates=True, synced_repos={"org/app"})
        self.assertTrue(_is_noise_email("Gemini <gemini-notes@google.com>", "Notes: Standup", "Quick Notes", [], **opts))
        self.assertTrue(_is_noise_email("Ana <ana@co.com>", "Updated invitation: Standup", "Join with Google Meet", ["invite.ics"], **opts))
        self.assertTrue(_is_noise_email("Ana (Jira) <jira@co.atlassian.net>", "[JIRA] (ALP-1) Foo", "Ana 1 made an update", [], **opts))
        self.assertTrue(_is_noise_email("Bot <notifications@github.com>", "Re: gist", "@x commented on this gist:", [], **opts))
        self.assertFalse(_is_noise_email("Ana (Jira) <jira@co.atlassian.net>", "[JIRA] Ana mentioned you on ALP-1", "@Sam check this", [], **opts))
        self.assertFalse(_is_noise_email("Bob <notifications@github.com>", "Re: [Other/repo] Fix (PR #2)", "@bob requested your review on: Other/repo#2 Fix.", [], **opts))

    def test_users_all_becomes_at_all_and_flags_broadcast_asks(self):
        self.db.upsert_raw_item(
            source_key="chat:spaces/S/messages/1",
            source_type="chat",
            thread_id="spaces/S/threads/t1",
            container="Process Updates (SPACE)",
            item_timestamp=iso(),
            modified_token="1",
            payload={"sender": "Ana", "text": "<users/all> please book a 15-min review meeting", "channel_role": "announcement"},
        )
        _, prompt = self.batch()
        self.assertIn("@all please book", prompt)
        self.assertNotIn("@someone", prompt)
        self.assertIn('"must_answer":true', prompt)

    def test_transcript_due_quote_rejects_yaml_key(self):
        text = "summary: s\nmy_action_items:\n- task: Send video\n  requester: Ana\n  due: '2026-11-24'\n  quote: 'Sam: I can send it right after standup.'\n"
        self.db.upsert_transcript("F1", "Standup", iso(), "raw")
        self.db.save_transcript_extraction("F1", text)
        bid, _ = self.batch()
        with self.assertRaisesRegex(extract.PatchError, "due_quote"):
            extract.apply(
                self.db, self.config,
                self.reply(
                    bid,
                    new_tasks=[self.ask(title="Send video", due="2026-11-24", due_quote="due: '2026-11-24'", evidence=["m2"])],
                    ignored={"handled": ["m1"]},
                ),
            )

    def test_open_waiting_note_can_be_resolved_in_prompt(self):
        self.chat(1, "Can you share the PoC?", sender="Sam Doe")
        self.chat(2, "Sure, after sync", sender="Ana")
        bid1, _ = self.batch()
        extract.apply(
            self.db, self.config,
            self.reply(bid1, waiting_on_others=[{"who": "Ana", "what": "Share PoC", "due": None, "evidence": ["c1", "c2"]}]),
        )
        self.chat(3, "Here is the PoC branch: https://github.com/org/repo", sender="Ana", when=iso(hours=1))
        bid2, prompt2 = self.batch()
        self.assertIn("open_waiting", prompt2)
        self.assertIn("W-001", prompt2)
        rep = extract.apply(
            self.db, self.config,
            self.reply(bid2, resolved=[{"id": "W-001", "outcome": "done", "reason": "Ana shared branch", "evidence": ["c1"]}]),
        )
        self.assertEqual(rep.closed, ["W-001 (waiting)"])
        with self.db.connect() as conn:
            self.assertIsNotNone(conn.execute("SELECT closed_at FROM notes WHERE id = 'W-001'").fetchone()[0])

    def test_drive_log_description_includes_event_date_and_name(self):
        from connectors.drive import _describe_doc

        localtime.set_timezone("UTC")
        desc = _describe_doc(
            "doc123",
            cal_info={
                "doc_title": "Notes by Gemini",
                "event_title": "Sprint Standup",
                "event_start": "2026-12-08T10:30:00Z",
            },
        )
        self.assertEqual(desc, '[2026-12-08 10:30] "Notes by Gemini" from event "Sprint Standup" (doc123)')

        same = _describe_doc(
            "doc456",
            cal_info={
                "doc_title": "Notes - Sprint Standup",
                "event_title": "Sprint Standup",
                "event_start": "2026-12-08",
            },
        )
        self.assertEqual(same, '[2026-12-08] "Notes - Sprint Standup" (doc456)')

        drive_only = _describe_doc("doc789", "Design Review", modified_time="2026-12-07T14:05:00Z")
        self.assertEqual(drive_only, '[2026-12-07 14:05] "Design Review" (doc789)')

    def test_late_shared_and_multi_attachment_transcripts_are_synced(self):
        from googleapiclient.errors import HttpError
        from connectors.drive import DOC_MIME, sync_drive_transcripts

        now = datetime.now(timezone.utc)
        last_sync = (now - timedelta(hours=2)).replace(microsecond=0).isoformat()
        self.db.set_sync_value("last_sync_drive", last_sync)

        late_mtime = (now - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
        already_mtime = (now - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        ancient_mtime = (now - timedelta(days=10)).strftime("%Y-%m-%dT%H:%M:%SZ")

        self.db.upsert_transcript("doc_already", "Standup - already saved", already_mtime, "existing notes " * 15)

        files_by_id = {
            "doc_late": {"id": "doc_late", "name": "Standup - Notes by Gemini", "mimeType": DOC_MIME, "modifiedTime": late_mtime, "trashed": False},
            "doc_already": {"id": "doc_already", "name": "Standup - already saved", "mimeType": DOC_MIME, "modifiedTime": already_mtime, "trashed": False},
            "doc_ancient": {"id": "doc_ancient", "name": "Old series notes", "mimeType": DOC_MIME, "modifiedTime": ancient_mtime, "trashed": False},
        }
        exported: list[str] = []

        class _Exec:
            def __init__(self, fn):
                self._fn = fn
            def execute(self):
                return self._fn()

        class _Files:
            def list(self, **_kwargs):
                return _Exec(lambda: {"files": [files_by_id["doc_already"]]})

            def get(self, fileId, **_kwargs):
                def _run():
                    if fileId == "doc_missing":
                        raise HttpError(SimpleNamespace(status=404, reason="Not Found"), b"not found")
                    return files_by_id[fileId]
                return _Exec(_run)

            def export(self, fileId, **_kwargs):
                def _run():
                    exported.append(fileId)
                    return ("Substantive meeting discussion about launch tasks and owners. " * 4).encode("utf-8")
                return _Exec(_run)

        drive_svc = SimpleNamespace(files=lambda: _Files())
        cfg = {
            **self.config,
            "drive_transcripts": {
                "enabled": True,
                "include_calendar_attachments": True,
                "folder_ids": [],
                "title_keywords": ["Notes by Gemini"],
                "exclude_title_keywords": [],
                "min_substantive_chars": 80,
            },
            "storage": {**self.config.get("storage", {}), "transcripts_dir": str(self.root / "transcripts")},
        }
        cal_meta = {
            "doc_missing": {"event_title": "Alpha standup", "doc_title": "Notes - Alpha standup", "event_start": late_mtime},
            "doc_late": {"event_title": "Alpha standup", "doc_title": "Notes by Gemini", "event_start": late_mtime},
            "doc_ancient": {"event_title": "Alpha standup", "doc_title": "Old series notes", "event_start": late_mtime},
        }
        with mock.patch("builtins.print"):
            stats = sync_drive_transcripts(drive_svc, None, self.db, cfg, calendar_doc_meta=cal_meta)

        self.assertEqual(exported, ["doc_late"])
        self.assertEqual(stats["inserted"], 1)
        self.assertEqual(stats["unchanged"], 1)
        self.assertEqual(stats["inaccessible"], 1)
        self.assertEqual(self.db.get_transcript_modified_time("doc_late"), late_mtime)
        self.assertIsNone(self.db.get_transcript_modified_time("doc_ancient"))


del Base

if __name__ == "__main__":
    unittest.main()
