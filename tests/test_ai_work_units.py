"""Work-reference conformance, not permission-to-send or checkpoint storage tests."""
import json
import unittest
from dataclasses import asdict, replace
from pathlib import Path

from core.ai_work_units import FORMAT, PART_BYTES, SourceRef, UnitRef, WorkMismatch, freeze_work


VECTORS = json.loads((Path(__file__).parent / "fixtures/ai/work_units.json").read_text(encoding="utf-8"))
SOURCE = SourceRef(**VECTORS["source"])
RECIPE = VECTORS["recipe_revision"]


class WorkUnits(unittest.TestCase):
    def test_shared_worker_vectors(self):
        self.assertEqual((FORMAT, PART_BYTES), (VECTORS["format"], VECTORS["part_bytes"]))
        for case in VECTORS["cases"]:
            with self.subTest(case=case["name"]):
                body = "".join(text * count for text, count in case["segments"])
                work = freeze_work(SOURCE, RECIPE, body)
                self.assertEqual(work.plan_id, case["plan_id"])
                self.assertEqual([asdict(u) for u in work.units], case["units"])
                pieces = [work.resolve(work.plan_id, UnitRef(**item)) for item in case["units"]]
                self.assertEqual("".join(pieces), body)
                offsets = [0]
                for piece, unit in zip(pieces, work.units, strict=True):
                    self.assertEqual(unit.start_byte, offsets[-1])
                    self.assertGreater(unit.end_byte, unit.start_byte)
                    self.assertLessEqual(len(piece.encode()), PART_BYTES)
                    offsets.append(unit.end_byte)
                self.assertEqual(offsets[-1], len(body.encode()))

    def test_foreign_stale_or_malformed_refs_do_not_render(self):
        body = "private 💬"
        original = freeze_work(SOURCE, RECIPE, body)
        [first] = original.units
        alternates = [freeze_work(replace(SOURCE, **{name: "changed"}), RECIPE, body)
                      for name in asdict(SOURCE)]
        alternates += [freeze_work(SOURCE, RECIPE + ".2", body),
                       freeze_work(SOURCE, RECIPE, "private 🌙")]  # same UTF-8 byte length
        for other in alternates:
            self.assertNotEqual(first.unit_id, other.units[0].unit_id)
            with self.assertRaises(WorkMismatch):
                other.resolve(original.plan_id, first)
            with self.assertRaises(WorkMismatch):
                other.resolve(other.plan_id, first)
            with self.assertRaises(WorkMismatch):
                other.after_checkpoint(original.plan_id, [])
        for changes in ({"ordinal": True}, {"start_byte": False}, {"end_byte": float(first.end_byte)},
                        {"ordinal": -1}, {"ordinal": 1}, {"end_byte": first.end_byte + 1},
                        {"end_byte": first.end_byte - 1}, {"start_byte": 2}, {"unit_id": "legacy"}):
            with self.subTest(changes=changes), self.assertRaises(WorkMismatch):
                original.resolve(original.plan_id, replace(first, **changes))
        self.assertNotIn(body, repr(original))

    def test_new_route_run_and_optional_context_do_not_rekey_held_source(self):
        body = "Ana: proposal\n" * 2000
        def rebuilt(_run, _route, _context_revision):
            # The Worker must separately authorize exact render inputs and check
            # ledger holds. None changes this source's logical work identity.
            return freeze_work(SOURCE, RECIPE, body)
        saved = rebuilt("run1", "large-model", "calendar1")
        resumed = rebuilt("run2", "small-model", "calendar2")
        self.assertGreater(len(saved.units), 1)
        self.assertEqual(resumed.after_checkpoint(saved.plan_id, [saved.units[0].unit_id]),
                         saved.units[1:])
        self.assertEqual(resumed.resolve(saved.plan_id, saved.units[1]),
                         saved.resolve(saved.plan_id, saved.units[1]))

    def test_checkpoint_is_exact_contiguous_prefix(self):
        work = freeze_work(SOURCE, RECIPE, "a" * (2 * PART_BYTES + 1))
        ids = [u.unit_id for u in work.units]
        for i in range(4):
            self.assertEqual(work.after_checkpoint(work.plan_id, ids[:i]), work.units[i:])
        for invalid in ([ids[1]], [ids[0], ids[2]], ids + [ids[-1]], [ids[0], ids[0]],
                        ["v1-legacy-saved-yaml"], None, "", {}, {ids[0]}):
            with self.subTest(invalid=invalid), self.assertRaises(WorkMismatch):
                work.after_checkpoint(work.plan_id, invalid)

    def test_exact_source_bytes_and_version_are_preserved(self):
        cases = ("à", "a\u0300", "\n", "\r\n", " ", "")
        self.assertEqual(len({freeze_work(SOURCE, RECIPE, b).plan_id for b in cases}), len(cases))
        for item in ("", "  ", None, "\ud800"):
            with self.assertRaises(ValueError):
                freeze_work(replace(SOURCE, source_id=item), RECIPE, "ok")
        with self.assertRaises(ValueError):
            freeze_work(SOURCE, "", "ok")
        with self.assertRaises(ValueError):
            freeze_work(SOURCE, RECIPE, "a\ud800")
