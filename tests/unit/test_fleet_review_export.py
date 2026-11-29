"""review export: the proposer's private copy of the open agent-decidable reviews (#3879 slice 3a).

Synthetic review ids and names only.
"""
from __future__ import annotations

from contextlib import redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import unittest
from unittest import mock

from skippercast.fleet import review
from skippercast.fleet.ais.process import WorkerError
from tests._support import ROOT


def row(n, kind="merge", status="open"):
    return {"id": f"{n:032x}", "kind": kind, "status": status, "region": "CA", "subject_name": f"Test Boat {n}",
            "candidate": {"name": f"TEST BOAT {n}"}, "proposal": None, "score": 0.5, "actions": ["dismiss"]}


class PagedWorker:
    """Answers GET reviews/open from a list of pages; records each call."""

    def __init__(self, pages):
        self.pages, self.calls = list(pages), []

    def get(self, path, **params):
        self.calls.append((path, params))
        return self.pages[len(self.calls) - 1]


class ReviewExportTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.out = self.dir / "open.json"

    def test_reads_every_page_and_writes_an_owner_only_file_with_counts_by_kind(self):
        worker = PagedWorker([{"reviews": [row(1), row(2, "mmsi")], "next": "c1"},
                              {"reviews": [row(3, "fact-conflict")], "next": None}])
        counts = review.export("CA", self.out, worker)
        self.assertEqual(counts, {"reviews": 3, "by_kind": {"fact-conflict": 1, "merge": 1, "mmsi": 1}})
        self.assertEqual(worker.calls, [("reviews/open", {"region": "CA"}), ("reviews/open", {"region": "CA", "cursor": "c1"})])
        self.assertEqual([r["id"] for r in json.loads(self.out.read_text())], [row(n)["id"] for n in (1, 2, 3)])
        self.assertEqual(stat.S_IMODE(self.out.stat().st_mode), 0o600)
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["open.json"])   # no temporary file left

    def test_a_bad_answer_writes_nothing_and_keeps_the_previous_export(self):
        self.out.write_text("previous")
        for pages in ([{"reviews": [row(1, "advisor-link")], "next": None}],   # a kind agents never decide
                      [{"reviews": [row(1, status="decided")], "next": None}],
                      [{"reviews": [row(1)], "next": "c1"}, {"reviews": [row(1)], "next": None}],   # repeated id
                      [{"reviews": [{**row(1), "id": "not-hex"}], "next": None}],
                      [{"reviews": "x", "next": None}],
                      ["x"]):
            with self.subTest(pages=pages), self.assertRaises(WorkerError):
                review.export("CA", self.out, PagedWorker(pages))
            self.assertEqual(self.out.read_text(), "previous")
            self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["open.json"])

    def test_a_malformed_page_cursor_keeps_the_previous_export(self):
        # The Worker ends with an explicit null and otherwise names a non-empty cursor string; a second page whose
        # "next" is missing or not that must not pass for a complete (but partial) queue.
        for bad in ({}, {"next": False}, {"next": 0}, {"next": ""}, {"next": 7}, {"next": ["c2"]}):
            self.out.write_text("previous")
            pages = [{"reviews": [row(1)], "next": "c1"}, {"reviews": [row(2)], **bad}]
            with self.subTest(next=bad), self.assertRaisesRegex(WorkerError, "unexpected page cursor"):
                review.export("CA", self.out, PagedWorker(pages))
            self.assertEqual(self.out.read_text(), "previous")
            self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["open.json"])

    def test_a_review_of_another_region_keeps_the_previous_export(self):
        for other in ({**row(2), "region": "OR"}, {**row(2), "region": None},
                      {k: v for k, v in row(2).items() if k != "region"}):
            self.out.write_text("previous")
            pages = [{"reviews": [row(1)], "next": "c1"}, {"reviews": [other, row(3)], "next": None}]
            with self.subTest(region=other.get("region", "missing")), \
                    self.assertRaisesRegex(WorkerError, "another region"):
                review.export("CA", self.out, PagedWorker(pages))
            self.assertEqual(self.out.read_text(), "previous")
            self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["open.json"])

    def test_stops_after_the_page_limit_without_writing(self):
        endless = [{"reviews": [row(n)], "next": f"c{n}"} for n in range(1, review.EXPORT_PAGES + 2)]
        with self.assertRaisesRegex(WorkerError, "more than"):
            review.export("CA", self.out, PagedWorker(endless))
        self.assertFalse(self.out.exists())

    def test_region_must_be_a_region_name(self):
        for region in ("", "../CA", "CA/x", "-CA"):
            with self.subTest(region=region), self.assertRaises(ValueError):
                review.export(region, self.out, PagedWorker([]))

    def test_cli_needs_the_job_identity_and_prints_counts_only(self):
        err = io.StringIO()
        with mock.patch.dict(os.environ, {}, clear=True), redirect_stderr(err):
            self.assertEqual(review.main(["export", "--region", "CA", "--out", str(self.out)]), 2)
        self.assertIn("no job token here: the review export runs in a registry data job", err.getvalue())
        self.assertFalse(self.out.exists())
        worker = PagedWorker([{"reviews": [row(1), row(2, "class")], "next": None}])
        out = io.StringIO()
        with mock.patch.object(review, "_job_worker", return_value=worker), redirect_stdout(out):
            self.assertEqual(review.main(["export", "--region", "CA", "--out", str(self.out)]), 0)
        self.assertEqual(json.loads(out.getvalue()), {"by_kind": {"class": 1, "merge": 1}, "reviews": 2})
        self.assertNotIn("Test Boat", out.getvalue())
        self.assertNotIn(row(1)["id"], out.getvalue())

    def test_cli_never_prints_the_path_when_it_cannot_write(self):
        err = io.StringIO()
        missing = self.dir / "no-such-dir" / "open.json"
        with mock.patch.object(review, "_job_worker", return_value=PagedWorker([{"reviews": [], "next": None}])), \
                redirect_stderr(err):
            self.assertEqual(review.main(["export", "--region", "CA", "--out", str(missing)]), 2)
        self.assertEqual(err.getvalue().strip(), "fleet review: cannot write the export file")

    def test_agent_kinds_match_the_worker(self):
        source = (ROOT / "server/fleet/admin/reviews.ts").read_text(encoding="utf-8")
        listed = re.search(r"AGENT_REVIEW_KINDS: readonly string\[\] = \[([^\]]*)\]", source)
        assert listed is not None
        self.assertEqual(tuple(re.findall(r"'([^']+)'", listed[1])), review.AGENT_KINDS)


if __name__ == "__main__":
    unittest.main()
