"""Regression tests for clustering, source preservation and the reproducible 274-page replay."""
import csv
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from concepts import Page
from experiment import clusters, overlay_existing, run

HERE = Path(__file__).resolve().parent


def page(title, existing=False):
    return Page(title, title, title, (title,), existing, title, frozenset(), frozenset())


class MergeTest(unittest.TestCase):
    def test_complete_link_and_existing_identity(self):
        p = [page(x) for x in "abc"]
        scores = [(.95,0,1,""), (.94,1,2,""), (.70,0,2,"")]
        self.assertEqual(clusters(p,scores,.9)[1], [[0,1]])
        p = [page("a",True),page("b",True)]
        self.assertEqual(clusters(p,[(.98,0,1,"")],.9)[1], [])

    def test_exact_match_keeps_sources(self):
        p = page("a")
        from dataclasses import replace
        merged, = overlay_existing([p],[replace(p,existing=True,sources=("b",))])
        self.assertEqual(merged.sources, ("a","b"))
        self.assertTrue(merged.existing)

    def test_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            expected = HERE / "results"
            params = json.loads((expected / "run.json").read_text())
            run(SimpleNamespace(pages=HERE/"pages.jsonl", cache=HERE/"vectors", cached_digest=params["digest"],
                                existing=None, model=params["model"], labels=HERE/"evaluation.tsv", threshold=None, out=out))
            for name in ("run.json", "merge-plan.json", "thresholds.tsv"):
                self.assertEqual((expected/name).read_bytes(),(out/name).read_bytes())
            with (out/"labeled-results.tsv").open() as f:
                self.assertEqual(len(list(csv.DictReader(f,delimiter="\t"))),36)
