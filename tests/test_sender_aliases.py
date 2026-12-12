"""Exact configured sender aliases in extraction and subsequent reply checks."""
import json

from core import extract, review
from test_briefing import Base


class SenderAliases(Base):
    def setUp(self):
        super().setUp()
        self.config["user"]["aliases"] = ["  S. Doe  ", "alt@example.com", "@Sam", "  ", None]
        self.config["chat"]["user_name_overrides"] = {"users/self": "s. DOE", "users/other": "S. Doe Jr"}

    def test_prompt_and_own_ask_use_the_same_mapped_identity(self):
        self.chat(1, "Please check this <users/other>", sender="users/self")
        self.chat(2, "Could you check this <users/self>?", sender="users/other")
        batch, prompt = self.batch()
        mine, other = json.loads(prompt.split("\nDATA\n", 1)[1])["groups"][0]["messages"]
        self.assertEqual(mine["from"], "me")
        self.assertNotIn("must_answer", mine)
        self.assertEqual(other["from"], "S. Doe Jr")
        self.assertIn("@me", other["text"])
        self.assertTrue(other["must_answer"])
        reply = self.reply(batch, new_tasks=[self.ask(kind="reply"), self.ask(title="Other", evidence=["c2"])])
        with self.assertRaisesRegex(extract.PatchError, "I am the one asking"):
            extract.apply(self.db, self.config, reply)

    def test_only_exact_senders_and_mailboxes_match(self):
        names = extract.Names(self.db, self.config)
        for sender in (" Sam Doe ", "Sam <sam@example.com>", " s. dOE ", "@SAM", "ALT@example.com",
                       "Sam <Alt@example.com>"):
            self.assertEqual(names.sender(sender), "me", sender)
        for sender in ("", "None", "S", "Doe", "S Doe", "S. Doe Jr", "Sam", "S. Doe <other@example.com>",
                       "Sam <other-alt@example.com>", "Sam <alt@example.com> and Ana <ana@example.com>",
                       "ana@example.com, Sam <alt@example.com>"):
            self.assertEqual(names.sender(sender), sender)
        self.assertFalse(names.is_me("S. Doe"))  # Jira's reporter fallback is not a message sender.
        self.config["user"]["aliases"] = "Sam"
        self.assertEqual(extract.Names(self.db, self.config).sender("S"), "S")

    def test_only_an_exact_later_reply_answers_the_mention(self):
        names = extract.Names(self.db, self.config)
        key = self.chat(1, "<users/self> please check the draft")
        self.chat(2, "I checked the draft", sender="users/other")
        self.assertEqual(extract.unanswered(self.db, names, [key])[0], "Ana")
        self.chat(3, "I checked the draft", sender="users/self")
        self.assertEqual(extract.unanswered(self.db, names, [key]), ("", "", ""))

    def test_review_rechecks_the_current_sender_before_accepting_proof(self):
        self.chat(1, "Please send the report")
        extract.apply(self.db, self.config, self.reply(self.batch()[0], new_tasks=[self.ask()]))
        self.chat(2, "I sent the report", sender="users/self")
        (_, evidence), = review.build(self.db, self.config, len, 10**6)
        self.assertTrue(evidence["items"]["T-001"]["messages"]["r1"][2])
        verdict = json.dumps({"verdicts": [{"id": "T-001", "verdict": "done", "proof": "r1"}]})
        self.config["user"]["aliases"] = []
        review.apply(self.db, self.config, verdict, evidence)
        self.assertEqual(self.db.get_tasks()[0]["status"], "open")
        self.config["user"]["aliases"] = ["S. Doe"]
        (_, current), = review.build(self.db, self.config, len, 10**6)
        review.apply(self.db, self.config, verdict, current)
        self.assertEqual(self.db.get_tasks()[0]["status"], "completed")
