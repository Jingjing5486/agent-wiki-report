import unittest

from searchwiki.batches import resolve
from searchwiki.registry import Registry


class BatchIdentityTests(unittest.TestCase):
    def test_reversed_decisions_preserve_each_sources_evidence(self):
        candidates = {}
        for i, (sid, title) in enumerate([("A", "股份回购"), ("B", "股票买回")], 1):
            candidates[f"{sid}/u001/1"] = (sid, "u001", {
                "title": title, "paragraphs": [{"text": sid, "pages": [i]}]})

        class Client:
            def ask(self, task, payload, validate, label):
                rows = [{"candidate_id": k, "target_id": "B/u001/1"} for k in reversed(candidates)]
                with test.assertRaises(ValueError):
                    validate({"assignments": rows[:1]})
                validate({"assignments": rows})

        test = self
        registry, ids = resolve(Client(), Registry(), candidates, "merge")
        self.assertEqual(len(set(ids.values())), 1)
        topic = next(iter(registry.topics.values()))
        for entry in topic["contributions"]:
            sid = entry["source_id"]
            self.assertEqual(entry["candidate_id"], f"{sid}/u001/1")
            self.assertEqual(entry["paragraphs"], [{"text": sid, "citations": [
                {"source_id": sid, "page": 1 if sid == "A" else 2}]}])
        self.assertEqual(len(topic["contributions"]), 2)
