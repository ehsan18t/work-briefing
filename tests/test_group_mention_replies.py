"""Unthreaded group acknowledgements affect waiting, not proof of completion."""
import json

from core import extract, localtime, review
from test_briefing import Base, iso


class GroupMentionReplies(Base):
    def setUp(self):
        super().setUp()
        self.config["user"]["aliases"] = ["S. Doe"]
        self.config["chat"]["user_name_overrides"] = {"users/self": "S. Doe"}
        self.names = extract.Names(self.db, self.config)

    def message(self, n, text="Got it!", sender="users/self", *, space="S", container="Team (GROUP_CHAT)",
                thread=None, minute=None, **extra):
        key = f"chat:spaces/{space}/messages/{n}"
        self.db.upsert_raw_item(
            source_key=key, source_type="chat", thread_id=thread or f"spaces/{space}/threads/{n}",
            container=container, item_timestamp=iso(minutes=-60 + (n if minute is None else minute)),
            modified_token="1", payload={"text": text, "sender": sender, "channel_role": "group", **extra},
        )
        return key

    def mention(self, n=1, **kwargs):
        return self.message(n, "<users/self> please send the report today", "Ana", **kwargs)

    def assert_waiting(self, key, waiting=True):
        expected = ("Ana", localtime.local_day(iso(minutes=-59)), "today") if waiting else ("", "", "")
        self.assertEqual(extract.unanswered(self.db, self.names, [key]), expected)

    def test_only_own_same_space_acknowledgement_counts(self):
        key = self.mention()
        self.message(2, space="Other")
        self.assert_waiting(key)
        self.message(3)
        self.assert_waiting(key, False)

    def test_ack_in_another_existing_thread_is_not_standalone(self):
        self.message(1, "The team lunch is at noon.", "Ben", thread="lunch")
        key = self.mention(2, thread="report")
        self.message(3, "Got it!", thread="lunch")
        self.assert_waiting(key)
        self.message(4, "Sending the report now", thread="report")
        self.assert_waiting(key, False)

    def test_group_label_with_dm_text_still_requires_a_direct_mention_and_matching_reply(self):
        label = "DIRECT_MESSAGE archive (GROUP_CHAT)"
        self.assert_waiting(self.message(1, "Please send the report today", "Ana", container=label), False)
        key = self.mention(container=label, space="B")
        self.message(2, "Lunch is at noon.", container=label, space="B")
        self.assert_waiting(key)

    def test_ambiguous_or_unrelated_turns_do_not_count(self):
        for n, turn in enumerate((
            {"sender": "S. Doe Jr"}, {"text": "Got it, lunch at noon"}, {"text": "Done?"},
            {"minute": 1}, {"minute": 242}, {"text": ""}, {"sender": "Ana"},
        )):
            with self.subTest(turn=turn):
                space = str(n)
                key = self.mention(space=space)
                self.message(2, space=space, **turn)
                self.assert_waiting(key)

    def test_intervening_topic_and_competing_asks(self):
        key = self.mention()
        self.message(2, "Lunch at noon?", "Ben")
        self.message(3)
        self.assert_waiting(key)
        first = self.mention(space="B")
        second = self.mention(2, space="B")
        self.message(3, space="B")
        self.assert_waiting(first)
        self.assert_waiting(second)

    def test_tied_turns_and_edit_after_reply(self):
        key = self.mention()
        self.message(2)
        self.message(3, "Something else", "Ben", minute=2)
        self.assert_waiting(key)
        edited = self.mention(space="B", edited_at=iso(minutes=-50))
        self.message(2, space="B")
        self.assert_waiting(edited)

    def test_dm_space_group_and_direct_address_boundaries(self):
        for i, (label, waiting) in enumerate((("GROUP_CHAT:S", False), ("Team (SPACE)", True),
                                              ("DIRECT_MESSAGE:S", False))):
            space = str(i)
            key = self.mention(space=space, container=label)
            self.message(2, space=space, container=label)
            self.assert_waiting(key, waiting)
        self.assert_waiting(self.message(1, "Please send it today", "Ana"), False)
        key = self.mention(2, thread="shared")
        self.message(3, "Here is the report", thread="shared")
        self.assert_waiting(key, False)

    def create_task(self):
        self.mention()
        extract.apply(self.db, self.config, self.reply(self.batch()[0], new_tasks=[self.ask()]))
        task, = self.db.get_tasks()
        self.assertEqual(task["waiting_on_me"], "Ana")
        self.assertTrue(task["due_date"])
        return task

    def review_task(self):
        (_, evidence), = review.build(self.db, self.config, len, 10**6)
        verdict = {"id": "T-001", "verdict": "done", "due_applies": False, "still_waiting": False}
        review.apply(self.db, self.config, json.dumps({"verdicts": [verdict]}), evidence)
        task, = self.db.get_tasks()
        self.assertEqual(task["status"], "open")
        return task

    def test_review_can_clear_inferred_due_and_flag_doubt_but_not_complete(self):
        original = self.create_task()
        before = self.review_task()
        self.assertEqual(before["due_date"], original["due_date"])
        self.assertEqual(before["waiting_on_me"], "Ana")
        self.assertNotIn("doubt", before["facts"])
        self.message(2)
        after = self.review_task()
        self.assertFalse(after["waiting_on_me"])
        self.assertIsNone(after["due_date"])
        self.assertIn("doubt", after["facts"])

    def test_acknowledged_before_apply_never_infers_waiting_or_due(self):
        self.mention()
        batch = self.batch()[0]
        self.message(2, "Will do.")
        extract.apply(self.db, self.config, self.reply(batch, new_tasks=[self.ask()]))
        task, = self.db.get_tasks()
        self.assertFalse(task["waiting_on_me"])
        self.assertIsNone(task["due_date"])
        self.assertEqual(task["status"], "open")

    def test_manual_date_survives(self):
        original = self.create_task()
        with self.db.connect() as conn:
            conn.execute("UPDATE tasks SET facts_json = ?", (json.dumps({"my_due": True}),))
        self.message(2)
        after = self.review_task()
        self.assertEqual(after["due_date"], original["due_date"])
        self.assertFalse(after["waiting_on_me"])
