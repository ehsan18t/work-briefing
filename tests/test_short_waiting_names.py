"""Meeting promises must mention a configured name in the cited statement."""
import yaml

from core import extract
from test_briefing import Base, iso


class ShortWaitingNames(Base):
    def accepted(self, *statements):
        self.db.upsert_transcript("F", "Planning", iso(), "Synthetic meeting")
        body = yaml.safe_dump({"summary": "Overview", "waiting_on_others": list(statements)})
        self.db.save_transcript_extraction("F", body)
        batch, _ = self.batch()
        waits = [{"who": "Taylor", "what": text, "evidence": [f"m{i}"]}
                 for i, text in enumerate(statements, start=2)]
        reply = self.reply(batch, waiting_on_others=waits, ignored={"not_mine": ["m1"]})
        report = extract.apply(self.db, self.config, reply)
        self.assertEqual(report.unprocessed, 0)
        with self.db.connect() as conn:
            return {r["title"] for r in conn.execute("SELECT title FROM notes WHERE type = 'waiting'")}

    def test_single_short_name_is_a_whole_word(self):
        self.config["user"]["name"] = "Li"
        direct = "Forward the design to LI."
        self.assertEqual(self.accepted(direct, "Tell Lily tomorrow", "Call Ali", "Publish the list"), {direct})

    def test_short_components_must_form_the_whole_name(self):
        direct = "Send @sam   DOE the checklist"
        self.assertEqual(self.accepted(direct, "Call Sam", "Ask Doe", "Ask Sam Doer", "Ask Sam or Doe"), {direct})

    def test_explicit_short_alias_does_not_replace_long_name_matching(self):
        self.config["user"].update(name="Samuel Green", aliases=["  Jo ", "", None])
        alias, long_name = "Send Jo the file", "Tell Samuel tomorrow"
        self.assertEqual(self.accepted(alias, long_name, "Send Joel the file", "Notify teammates"), {alias, long_name})

    def test_name_cannot_be_assembled_across_two_statements(self):
        self.db.upsert_transcript("F", "Planning", iso(), "Synthetic meeting")
        self.db.save_transcript_extraction("F", "summary: Tell Sam\nwaiting_on_others: ['Doe will call']\n")
        waits = [{"who": "Taylor", "what": "Call", "evidence": ["m1", "m2"]}]
        reply = self.reply(self.batch()[0], waiting_on_others=waits)
        self.assertEqual(extract.apply(self.db, self.config, reply).notes, 0)

    def test_short_names_keep_bengali_vowel_marks(self):
        self.config["user"].update(name="মিনা", aliases=["দীপ", "না"])
        direct, alias = "Send to মিনা", "Ask দীপ"
        self.assertEqual(self.accepted(direct, alias, "Send to মুনা", "Ask দিপা", "Tell নীলা"), {direct, alias})

    def test_short_names_respect_canonical_equivalence_and_word_boundaries(self):
        self.config["user"].update(name="Jo", aliases=["Léa", "Zo\u0308e"])
        direct, composed, decomposed = "Tell Jo", "Tell Zöe", "Tell Le\u0301a"
        self.assertEqual(self.accepted(direct, composed, decomposed, "Tell Jo\u0308rg", "Tell Jörg", "Tell Lea"),
                         {direct, composed, decomposed})
