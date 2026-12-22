"""Daily publish reports missing discussion coverage without hiding snapshot failures.

Offline: a fake discussion engine reproduces upstream source failures without network access.
"""
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import textwrap
import unittest
from datetime import datetime, timezone
from pathlib import Path

from tests._support import ROOT

WORKFLOW = ROOT / ".github/workflows/daily-data.yml"
STEP = "Report recent discussion coverage"
FAKE_ENGINE = """import json, sys
out = [a.split("=", 1)[1] for a in sys.argv if a.startswith("--output=")][0]
json.dump({"source_status": {"reddit": "error", "grounding": "unreachable"}, "items": []}, open(out, "w"))
"""


def steps():
    body = WORKFLOW.read_text(encoding="utf-8").split("\n  refresh:\n", 1)[1].split("    steps:\n", 1)[1]
    return re.split(r"^      - ", body, flags=re.M)[1:]


def block(name):
    found = [b for b in steps() if b.startswith("name: " + name + "\n")]
    assert len(found) == 1, (name, len(found))
    return found[0]


def by_id(step_id):
    found = [b for b in steps() if re.search(r"(?m)^        id: " + re.escape(step_id) + r"$", b)]
    assert len(found) == 1, (step_id, len(found))
    return found[0]


def run_report(workdir, snapshot):
    """Run the real report-discussion step script; return (rc, stdout+stderr, summary)."""
    if snapshot is not None:
        target = workdir / "var/daily/recent-intel.json"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(snapshot if isinstance(snapshot, str) else json.dumps(snapshot), encoding="utf-8")
    run = block(STEP).split("        run: |\n", 1)[1]
    opener, body = textwrap.dedent(run).split("\n", 1)
    assert opener == "python - <<'PY'"
    source, closer = body.rstrip().rsplit("\n", 1)
    assert closer == "PY"
    script = workdir / "report_discussion.py"
    script.write_text(source + "\n", encoding="utf-8")
    summary = workdir / "summary.md"
    summary.write_text("", encoding="utf-8")
    env = {"PATH": os.environ["PATH"], "GITHUB_STEP_SUMMARY": str(summary)}
    res = subprocess.run([sys.executable, str(script)], cwd=workdir, env=env, capture_output=True, text=True, timeout=60)
    return res.returncode, res.stdout + res.stderr, summary.read_text(encoding="utf-8")


def snap(usable, total=1, status="degraded"):
    return {"schema_version": 1, "checks": {}, "candidates": [],
            "health": {"status": status, "jobs_usable": usable, "jobs_total": total, "watchlist_queries": 12}}


def outcome(rc):
    # continue-on-error does NOT change steps.<id>.outcome, only .conclusion; the summary reads outcome.
    return "success" if rc == 0 else "failure"


class G19(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="g19-")))

    # --- R1 (RED on main): both providers failed -> warning, step succeeds ---
    def test_r1_all_sources_failed_warns_and_passes(self):
        rc, out, summary = run_report(self.tmp, snap(0))
        self.assertEqual(rc, 0, out)
        self.assertIn("::warning::Recent discussion coverage is degraded", out)
        self.assertIn("::warning::No recent discussion source completed; explicit failure status was published.", out)
        self.assertIn("0/1 searches returned usable source status", summary)

    # --- R2/R3 controls (GREEN on main, must stay) ---
    def test_r2_partial_warns(self):
        rc, out, _ = run_report(self.tmp, snap(1, 2))
        self.assertEqual(rc, 0, out)
        self.assertIn("::warning::Recent discussion coverage is degraded", out)
        self.assertNotIn("No recent discussion source completed", out)

    def test_r3_ok_is_silent(self):
        rc, out, _ = run_report(self.tmp, snap(1, 1, "ok"))
        self.assertEqual(rc, 0, out)
        self.assertNotIn("::warning::", out)

    # --- R4/R5 negative controls (GREEN on main, must stay): no snapshot / unreadable snapshot stay FATAL ---
    def test_r4_missing_snapshot_still_fails(self):
        rc, out, _ = run_report(self.tmp, None)
        self.assertNotEqual(rc, 0, out)
        self.assertIn("Recent discussion research produced no snapshot", out)

    def test_r5_malformed_snapshot_still_fails(self):
        rc, out, _ = run_report(self.tmp, '{"schema_version":1,"candidates":[]}')
        self.assertNotEqual(rc, 0, out)
        rc2, out2, _ = run_report(self.tmp, "not json")
        self.assertNotEqual(rc2, 0, out2)

    # --- R6 (RED on main): the daily summary must not name a blocking failure for degraded discussion ---
    def test_r6_summary_has_no_blocking_failure(self):
        spec = importlib.util.spec_from_file_location("dss", ROOT / "scripts/daily_stage_summary.py")
        dss = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(dss)
        rc, out, _ = run_report(self.tmp, snap(0))
        outcomes = dict.fromkeys(dss.STAGES, "success") | {"discussion": "failure", "report-discussion": outcome(rc)}
        (self.tmp / "published").mkdir(exist_ok=True)
        (self.tmp / "published/latest.json").write_text('{"generated_at":"2026-11-30T04:00:00+00:00"}')
        text = dss.render(self.tmp, outcomes, datetime(2026, 11, 30, 5, tzinfo=timezone.utc))
        self.assertIn("First failed stage: Discover recent local fishing discussions (non-blocking)", text)
        self.assertIn("First blocking failure: none", text)

    # --- R7 structural: publish-step-conclusion rule; the fix is IN the step, nothing else softened ---
    def test_r7_gates_not_softened(self):
        report = block(STEP)
        self.assertNotRegex(report, r"(?m)^        continue-on-error:", "fix in-step, not continue-on-error (hides R4/R5)")
        self.assertIn("if: always()", report)
        publish, verify = by_id("publish"), by_id("verify")
        for b in (publish, verify):
            self.assertNotRegex(b, r"(?m)^        continue-on-error:")
        self.assertNotRegex(publish, r"(?m)^        if:")
        self.assertIn("python scripts/withhold_catch.py var/published", publish)
        self.assertIn("python scripts/data_branch_census.py var/published", publish)
        self.assertIn("bash scripts/publish_branch_snapshot.sh data var/published", publish)
        self.assertIn("bash scripts/publish_branch_r2.sh var/published data", publish)
        soft = sorted(re.search(r"(?m)^        id: ([\w-]+)$", b).group(1) if re.search(r"(?m)^        id: ([\w-]+)$", b) else b.split("\n", 1)[0]
                      for b in steps() if re.search(r"(?m)^        continue-on-error: true$", b))
        self.assertEqual(soft, ["discussion", "groundfish", "name: Summarize the daily refresh", "products", "surveys"])

    # --- R8 end-to-end negative control (GREEN on main for the collector half, RED for the report half) ---
    def test_r8_real_collector_failure_snapshot_then_report(self):
        engine = self.tmp / "fake_engine.py"
        engine.write_text(FAKE_ENGINE, encoding="utf-8")
        daily = self.tmp / "var/daily"
        env = {"PATH": os.environ["PATH"]}
        col = subprocess.run([sys.executable, str(ROOT / "scripts/collect_recent_intel.py"), "--engine", str(engine),
                              "--output", str(daily)], cwd=self.tmp, env=env, capture_output=True, text=True, timeout=120)
        self.assertNotEqual(col.returncode, 0, "collector still exits non-zero (discussion outcome=failure, non-blocking)")
        data = json.loads((daily / "recent-intel.json").read_text())
        self.assertEqual(data["health"]["jobs_usable"], 0)
        self.assertEqual(data["health"]["status"], "degraded")
        self.assertTrue(all(c["status"] == "failed" for c in data["checks"].values()))
        rc, out, _ = run_report(self.tmp, None)  # read the collector's own file
        self.assertEqual(rc, 0, out)
        self.assertIn("No recent discussion source completed", out)


if __name__ == "__main__":
    unittest.main()
