"""Offline acceptance for the writer boundary; all inputs are synthetic."""
import json
from os import replace
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts.withhold_catch import scrub
from tests._support import ROOT

SCRIPTS = ROOT / "scripts"
ROW = {"boat": "Synthetic Vessel", "catches": [{"species": "example", "count": 3}]}
FEED = {
    "schema_version": 1,
    "report_ports": ["Example Port"],
    "reports": [ROW],
    "charter_reports": {"status": "ok"},
    "sources": {
        "sst": {"kind": "grid", "status": "ok"},
        "catches-day": {"data": {"reports": [ROW]}},
        "odd-id": {"kind": "charter-reports"},
    },
    "health": {"status": "ok", "recent_report_days_ok": 5, "issues": ["catches-day", "buoy"]},
    "limitations": ["example"],
}
CLEAN = {
    "schema_version": 1, "report_ports": [], "reports": [],
    "sources": {"sst": FEED["sources"]["sst"]},
    "health": {"status": "ok", "issues": ["buoy"]},
    "limitations": ["example"],
}


class WithholdTests(unittest.TestCase):
    def setUp(self):
        self.published = Path(self.enterContext(tempfile.TemporaryDirectory())) / "published"
        self.published.mkdir()

    def put(self, relative, text):
        path = self.published / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def run_script(self, name):
        return subprocess.run([sys.executable, str(SCRIPTS / f"{name}.py"), str(self.published)],
                              capture_output=True, text=True, check=False)

    def test_t1_removes_rows_sources_and_health_markers(self):
        # A source whose key does not start with catches- can still carry restricted data.
        path = self.put("latest.json", json.dumps(FEED))
        result = self.run_script("withhold_catch")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(path.read_bytes()), CLEAN)
        self.assertIn("files_changed=1 rows_removed=2 sources_removed=2", result.stdout)

    def test_t2_clean_file_is_byte_identical(self):
        original = json.dumps(CLEAN, indent=3) + "\n"
        path = self.put("latest.json", original)
        result = self.run_script("withhold_catch")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("files_changed=0", result.stdout)
        self.assertEqual(path.read_bytes(), original.encode())

    def test_t3_unexpected_shape_is_rejected(self):
        # Passing an array through could leave an unredacted row in the snapshot.
        self.put("latest.json", json.dumps([ROW]))
        result = self.run_script("withhold_catch")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertNotIn(ROW["boat"], result.stderr + result.stdout)

    def test_t4_snapshot_round_trip_and_independent_census(self):
        # Cover all four writer destinations; a new path outside the filter must trip the census.
        for path in ("latest.json", "history/2026-11-26.json", "regions/example/latest.json",
                     "regions/example/history/2026-11-26.json"):
            self.put(path, json.dumps(FEED))
        readme = self.put("README.md", "unchanged\n")
        auxiliary = self.put("unexpected.json", json.dumps({"nested": [ROW]}))
        result = self.run_script("withhold_catch")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("files_changed=4 rows_removed=8 sources_removed=8", result.stdout)
        census = self.run_script("data_branch_census")
        self.assertEqual(census.returncode, 1, census.stderr)
        self.assertIn("files_with_report_rows=1 total_report_rows=1", census.stdout)
        self.assertNotIn(ROW["boat"], census.stdout + census.stderr)
        auxiliary.write_text("{}", encoding="utf-8")
        census = self.run_script("data_branch_census")
        self.assertEqual(census.returncode, 0, census.stderr)
        self.assertIn("files_with_report_rows=0 total_report_rows=0", census.stdout)
        self.assertIn("charter_report_sources=0", census.stdout)
        retry = self.run_script("withhold_catch")
        self.assertEqual(retry.returncode, 0, retry.stderr)
        self.assertIn("files_changed=0", retry.stdout)
        self.assertEqual(readme.read_bytes(), b"unchanged\n")

    def test_standalone_health_and_index_are_scrubbed_and_independently_gated(self):
        # The standalone health and index copies bypassed the feed scrub and leaked
        # markers even when the latest and historical feeds had been cleaned.
        for relative in ("health.json", "regions/example/health.json", "regions/index.json"):
            for marker in ({"recent_report_days_ok": 0}, {"issues": ["buoy", "catches-day"]}):
                with self.subTest(relative=relative, marker=tuple(marker)):
                    clean_health = {"region_id": "example", "status": "degraded", "issues": ["buoy"]}
                    dirty_health = {**clean_health, **marker}
                    if relative == "regions/index.json":
                        clean = {"schema_version": 1, "regions": [clean_health]}
                        dirty = {"schema_version": 1, "regions": [dirty_health]}
                    else:
                        clean, dirty = clean_health, dirty_health
                    path = self.put(relative, json.dumps(dirty))
                    census = self.run_script("data_branch_census")
                    self.assertEqual(census.returncode, 1, census.stderr)
                    self.assertIn("withheld_health_markers=1", census.stdout)
                    self.assertNotIn("catches-day", census.stdout + census.stderr)
                    self.assertEqual(self.run_script("withhold_catch").returncode, 0)
                    clean_bytes = path.read_bytes()
                    self.assertEqual(json.loads(clean_bytes), clean)
                    self.assertEqual(self.run_script("data_branch_census").returncode, 0)
                    self.assertEqual(scrub(self.published), (0, 0, 0))
                    self.assertEqual(path.read_bytes(), clean_bytes)

    def test_interrupted_scrub_leaves_whole_files_and_retry_finishes(self):
        # Fail replacing the second feed after the first was committed to disk.
        original = json.dumps(FEED)
        before = self.put("history/2026-11-26.json", original)
        after = self.put("latest.json", original)

        def interrupt(source, target):
            if target == after:
                raise OSError("simulated interrupted write")
            replace(source, target)

        with patch("scripts.withhold_catch.os.replace", side_effect=interrupt), self.assertRaises(OSError):
            scrub(self.published)
        self.assertEqual(json.loads(before.read_bytes()), CLEAN)
        self.assertEqual(after.read_bytes(), original.encode())
        self.assertEqual(self.run_script("data_branch_census").returncode, 1)
        self.assertEqual(scrub(self.published), (1, 2, 2))
        self.assertEqual(self.run_script("data_branch_census").returncode, 0)

    def test_legacy_degraded_reasons_are_gated_and_scrubbed(self):
        # Historical feeds leaked a source marker even with zero rows and sources.
        clean = {**CLEAN, "health": {**CLEAN["health"], "degraded_reasons": ["buoy: source_stale"]}}
        legacy = {**clean, "health": {**clean["health"], "degraded_reasons": [
            "charter_reports: source_stale", "buoy: source_stale",
        ]}}
        current = self.put("latest.json", json.dumps(clean))
        root = self.put("history/2026-11-17.json", json.dumps(legacy))
        regional = self.put("regions/example/history/2026-11-17.json", json.dumps(legacy))
        census = self.run_script("data_branch_census")
        self.assertEqual(census.returncode, 1, census.stderr)
        self.assertIn("withheld_health_markers=2", census.stdout)
        self.assertNotIn("charter_reports: source_stale", census.stdout + census.stderr)
        self.assertEqual(scrub(self.published), (2, 0, 0))
        self.assertEqual(json.loads(root.read_bytes()), clean)
        self.assertEqual(json.loads(regional.read_bytes()), clean)
        self.assertEqual(current.read_text(), json.dumps(clean))
        self.assertEqual(self.run_script("data_branch_census").returncode, 0)
        self.assertEqual(scrub(self.published), (0, 0, 0))

    def test_census_refuses_marker_in_an_unfamiliar_field(self):
        # An allowlist of field names alone would miss a new nested marker.
        self.put("unexpected.json", json.dumps({"nested": ["charter-reports: source_stale"]}))
        census = self.run_script("data_branch_census")
        self.assertEqual(census.returncode, 1, census.stderr)
        self.assertIn("withheld_health_markers=1", census.stdout)

    def test_census_refuses_restricted_object_keys_without_printing_them(self):
        # The scrub does not know this shape; the census must catch key-only markers.
        for key in ("catches-legacy", "charter-reports: source_stale", "charter_reports_legacy",
                    "charter_reports", "recent_report_days_ok"):
            with self.subTest(key=key):
                self.put("unexpected.json", json.dumps({"unfamiliar": [{key: {}}]}))
                self.assertEqual(self.run_script("withhold_catch").returncode, 0)
                census = self.run_script("data_branch_census")
                self.assertEqual(census.returncode, 1, census.stderr)
                self.assertEqual(census.stdout, "json_files=1 files_with_report_rows=0 total_report_rows=0 "
                                 "charter_report_sources=0 withheld_health_markers=1\n")
                self.assertEqual(census.stderr, "")
        self.put("unexpected.json", json.dumps({"unfamiliar": [{"buoy: source_stale": {}}]}))
        self.assertEqual(self.run_script("data_branch_census").returncode, 0)

    def test_duplicate_auxiliary_keys_cannot_hide_restricted_markers(self):
        # The default JSON decoder keeps only the last value of duplicate keys.
        self.put("unexpected.json", '{"nested":{"catches-legacy":{}},"nested":{}}')
        census = self.run_script("data_branch_census")
        self.assertEqual(census.returncode, 2)
        self.assertEqual(census.stdout, "")
        self.assertNotIn("catches-legacy", census.stderr)

    def test_malformed_auxiliary_json_blocks_publication(self):
        self.put("unexpected.json", "{")
        self.assertEqual(self.run_script("data_branch_census").returncode, 2)

    def test_workflow_checks_before_both_publishers(self):
        # A second publisher or a lease retry must not reuse an unchecked snapshot.
        folder = ROOT / ".github/workflows"
        # Discover writers independently of the snapshot path. Loading a snapshot
        # is read-only; any R2 invocation or Git write to data needs this check.
        publish = re.compile(r"""publish_branch_snapshot\.sh (?:data|"data"|'data')(?= )""")
        r2 = re.compile(r"publish_branch_r2\.sh\b")
        load = "publish_branch_snapshot.sh --load data var/published"
        scrub = "python scripts/withhold_catch.py var/published"
        census = "python scripts/data_branch_census.py var/published"
        found = []
        for path in sorted(folder.glob("*.y*ml")):
            workflow = path.read_text()
            if path.name == "buoy-history.yml":
                self.assertEqual(sum(scrub in line or census in line
                                     for line in workflow.splitlines()), 2)
            workflow = " ".join(workflow.replace("\\\n", "").split())
            git_writes = list(publish.finditer(workflow))
            r2_writes = list(r2.finditer(workflow))
            if not (git_writes or r2_writes):
                continue
            found.append(path.name)
            with self.subTest(workflow=path.name):
                self.assertEqual(len(git_writes), 1, "expected exactly one Git data publisher")
                self.assertEqual(len(r2_writes), 1, "expected exactly one R2 data publisher")
                git_write, = git_writes
                r2_write, = r2_writes
                self.assertTrue(workflow.startswith(" var/published ", git_write.end()))
                self.assertEqual(workflow[r2_write.end():].split()[:2], ["var/published", "data"])
                # If the writer reloads on a lost lease, both checks must be inside
                # the loop, after the last mutation and before either publisher.
                start = (workflow.index("for attempt in 1 2 3; do")
                         if "for attempt in 1 2 3; do" in workflow else workflow.index(load))
                if path.name == "daily-data.yml":
                    self.assertLess(workflow.index(scrub, start),
                                    workflow.index("cp var/published/latest.json var/previous.json"))
                    start = workflow.index("cp docs/data-feed-readme.md")
                elif path.name == "buoy-history.yml":
                    start = workflow.index("cp var/history/regions/morro-bay/history.json", start)
                if "for attempt in 1 2 3; do" in workflow:
                    checked = workflow.find(scrub + " && " + census + " || exit 1", start)
                else:
                    checked = workflow.find(census, workflow.index(scrub, start))
                self.assertNotEqual(checked, -1, "missing final catch gate")
                self.assertLess(checked, min(git_write.start(), r2_write.start()))
        self.assertIn("daily-data.yml", found)
        self.assertIn("buoy-history.yml", found)
