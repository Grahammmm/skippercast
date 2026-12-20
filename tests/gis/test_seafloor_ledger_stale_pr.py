"""A no-change seafloor run closes an earlier bot ledger PR only when it proves the PR superseded."""
import json
import os
import subprocess
import sys

import pytest
import yaml

from tests._support import ROOT

REPO = "example/skippercast"
BRANCH = "codex/seafloor-ledger-refresh"
RUN_URL = "https://github.com/example/skippercast/actions/runs/1"
BOT = {"login": "app/github-actions", "is_bot": True}
OLD, NEW = "a" * 40, "d" * 40


def ledger(tier2_a, tier2_b):
    rows = [{"id": "north-r01", "region": "north", "tier1_km2": 1.0, "tier2_km2": tier2_a, "last_survey_run": "x"},
            {"id": "south-r01", "region": "south", "tier1_km2": 1.0, "tier2_km2": tier2_b, "last_survey_run": "y"}]
    return {"schema_version": 1, "scope": "central-coast", "reaches": rows,
            "totals": {"tier2_km2": tier2_a + tier2_b}}


def close_step():
    steps = yaml.load((ROOT / ".github/workflows/seafloor.yml").read_text(), Loader=yaml.BaseLoader)["jobs"]["ledger"]["steps"]
    return next(s for s in steps if "seafloor_stale_ledger_pr.py" in s.get("run", ""))


def replay(tmp_path, *, pr_ledger, batch, failures=(), publication="success", moves=False):
    """Run the real workflow step with only gh stubbed; return the gh calls."""
    step = close_step()
    assert step["if"] == "github.ref == 'refs/heads/main' && steps.reconcile.outputs.data_changed == 'false'"
    assert step["env"]["PUBLICATION_RESULT"] == "${{ needs.publish.result }}"
    (tmp_path / "scripts").symlink_to(ROOT / "scripts")
    (tmp_path / "dist/data").mkdir(parents=True)
    (tmp_path / "dist/data/seafloor-ledger.json").write_text(json.dumps(ledger(76.5, 3.0)))
    (tmp_path / "var/seafloor").mkdir(parents=True)
    (tmp_path / "var/seafloor/matrix.json").write_text(json.dumps({"include": [{"reach": r, "region": r[:5]} for r in batch]}))
    (tmp_path / "var/seafloor/published.json").write_text(json.dumps({"failures": list(failures)}))
    prs = [{"number": 4587, "author": BOT, "isCrossRepository": False, "headRefOid": OLD},
           {"number": 11, "author": BOT, "isCrossRepository": True, "headRefOid": OLD},
           {"number": 12, "author": {"login": "someone", "is_bot": False}, "isCrossRepository": False, "headRefOid": OLD}]
    (tmp_path / "prs.json").write_text(json.dumps(prs))
    (tmp_path / f"ledger-{OLD}.json").write_text(json.dumps(pr_ledger))
    (tmp_path / "head").write_text(OLD)
    shim = tmp_path / "python"  # a symlink would lose the virtualenv's site-packages
    shim.write_text(f'#!/bin/bash\nexec "{sys.executable}" "$@"\n')
    shim.chmod(0o755)
    gh = tmp_path / "gh"
    # A concurrent writer (moves=True) pushes NEW right after the run lists the PR.
    gh.write_text(f'''#!/bin/bash
echo "$*" >> calls.log
case "$1 $2" in
  "pr list") [[ "$*" == "pr list --repo {REPO} --head {BRANCH} --base main --state open "* ]] || exit 98
             cat prs.json; {"echo -n " + NEW + " > head" if moves else ":"} ;;
  "api -H") cat "ledger-${{4##*ref=}}.json" ;;
  "pr close"|"pr reopen") ;;
  "pr view") printf '{{"headRefOid": "%s"}}' "$(cat head)" ;;
  *) exit 99 ;;
esac
''')
    gh.chmod(0o755)
    env = {"PATH": f"{tmp_path}:/usr/bin:/bin", "PYTHONPATH": f"{ROOT / 'src'}:{ROOT}", "GITHUB_REPOSITORY": REPO,
           "RUN_URL": RUN_URL, "PUBLICATION_RESULT": publication, "HOME": os.environ.get("HOME", str(tmp_path))}
    script = tmp_path / "step.sh"
    script.write_text(step["run"])
    result = subprocess.run(["bash", "-eo", "pipefail", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    log = tmp_path / "calls.log"
    return log.read_text().splitlines() if log.exists() else []


def writes(calls):
    return [c for c in calls if c.startswith(("pr close", "pr reopen"))]


def test_complete_run_closes_the_superseded_bot_pr_only(tmp_path):
    # #4587: a failed screen refresh set tier 2 to 0; a complete run re-checked that reach.
    calls = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"])
    assert writes(calls) == [f"pr close 4587 --repo {REPO} --comment Stale: seafloor run {RUN_URL} reconciled every "
                             f"reach this PR changes at {OLD} and found main already current."]
    assert f"api -H Accept: application/vnd.github.raw+json repos/{REPO}/contents/dist/data/seafloor-ledger.json?ref={OLD}" in calls


def test_scoped_run_keeps_a_pr_for_another_region(tmp_path):
    # A south-only dispatch proves nothing about the pending north change.
    calls = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["south-r01"])
    assert writes(calls) == []


def test_top_level_difference_keeps_the_pr(tmp_path):
    changed = {**ledger(76.5, 3.0), "scope": "other"}
    assert writes(replay(tmp_path, pr_ledger=changed, batch=["north-r01", "south-r01"])) == []


@pytest.mark.parametrize("failures,publication", [([{"reach": "north-r01", "reason": "processing-failed"}], "success"),
                                                  ([], "failure")])
def test_incomplete_run_keeps_the_pr_without_reading_it(tmp_path, failures, publication):
    calls = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"],
                   failures=failures, publication=publication)
    assert calls == []


def test_head_moved_during_the_check_is_reopened(tmp_path):
    calls = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"], moves=True)
    assert [c.split(" --comment")[0] for c in writes(calls)] == [f"pr close 4587 --repo {REPO}",
                                                                 f"pr reopen 4587 --repo {REPO}"]
    assert f"moved from {OLD} to {NEW}" in writes(calls)[1]
