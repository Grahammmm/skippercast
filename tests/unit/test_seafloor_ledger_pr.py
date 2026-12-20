"""Seafloor ledger bot PR: the required sign-off check runs on its exact head, and a stale PR closes."""
import json
import subprocess

import pytest
import yaml

from tests._support import ROOT

WORKFLOWS = ROOT / ".github/workflows"
BRANCH = "codex/seafloor-ledger-refresh"
REPO = "example/skippercast"


def load_workflow(name):
    return yaml.load((WORKFLOWS / name).read_text(), Loader=yaml.BaseLoader)


def ledger_steps():
    return load_workflow("seafloor.yml")["jobs"]["ledger"]["steps"]


def run_step(step, tmp_path, env):
    script = tmp_path / "step.sh"
    script.write_text(step["run"])
    return subprocess.run(["bash", "-eo", "pipefail", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True)


@pytest.mark.parametrize("fault", [None, "moved-ref", "moved-pr", "other-branch"])
def test_ledger_pr_runs_required_signoff_on_exact_head(tmp_path, fault):
    # Ledger PRs (e.g. #4587) got only ci.yml, so the required sign-off context never appeared.
    steps = ledger_steps()
    dispatch = next((s for s in steps if "gh workflow run dco.yml" in s.get("run", "")), None)
    assert dispatch is not None, "ledger PR head has no dispatch for the required sign-off check"
    assert dispatch["env"]["PR"] == "${{ steps.ledger-pr.outputs.pull-request-number }}"
    assert dispatch["env"]["HEAD"] == "${{ steps.ledger-pr.outputs.pull-request-head-sha }}"
    assert dispatch["if"] == ("${{ !cancelled() && (steps.ledger-pr.outputs.pull-request-operation == 'created' || "
                              "steps.ledger-pr.outputs.pull-request-operation == 'updated') }}")
    signoff = load_workflow("dco.yml")["jobs"]["sign-off"]
    resolve, verify = [s for s in signoff["steps"] if "'workflow_dispatch'" in s.get("if", "")]

    branch = "bot/other" if fault == "other-branch" else BRANCH
    head, base, old = "a" * 40, "b" * 40, "c" * 40
    details = {"full_name": REPO, "fork": False}
    pr = {"state": "open", "head": {"ref": branch, "sha": old if fault == "moved-pr" else head, "repo": details},
          "base": {"ref": "main", "sha": base, "repo": details}, "commits": 1}
    # The ledger commit is authored as the owner (exempt), like #4587's e46eef95.
    commit = {"sha": head, "author": {"login": "Grahammmm"},
              "commit": {"author": {"name": "Grahammmm", "email": "13221608+Grahammmm@users.noreply.github.com"},
                         "message": "Refresh screened seafloor ledger"}}
    (tmp_path / "pr.json").write_text(json.dumps(pr))
    (tmp_path / "pages.json").write_text(json.dumps([[commit]]))
    gh = tmp_path / "gh"
    gh.write_text(f'''#!/bin/bash
case "$*" in
  'workflow run dco.yml --repo {REPO} --ref {BRANCH} -f pr=7 -f head={head}') ;;
  'api repos/{REPO}/pulls/7') cat pr.json ;;
  'api --paginate --slurp repos/{REPO}/pulls/7/commits?per_page=100') cat pages.json ;;
  'api -H Accept: application/vnd.github.raw+json repos/{REPO}/contents/scripts/check_dco.py?ref={base}') cat "$CHECKER" ;;
  *) exit 99 ;;
esac
''')
    gh.chmod(0o755)
    output = tmp_path / "outputs"
    output.touch()
    env = {"PATH": f"{tmp_path}:/usr/bin:/bin", "CHECKER": str(ROOT / "scripts/check_dco.py"), "PR": "7", "HEAD": head,
           "GITHUB_REPOSITORY": REPO, "GITHUB_REF": f"refs/heads/{branch}", "GITHUB_OUTPUT": str(output),
           "GITHUB_SHA": old if fault == "moved-ref" else head, "RUNNER_TEMP": str(tmp_path), "FORK": "false"}

    assert run_step(dispatch, tmp_path, env).returncode == 0
    resolution = run_step(resolve, tmp_path, env)
    if fault:
        assert resolution.returncode == (4 if fault == "moved-pr" else 1) and not output.read_text().strip()
        return
    assert resolution.returncode == 0, resolution.stderr
    env.update({k.upper(): v for k, v in (line.split("=", 1) for line in output.read_text().splitlines())})
    result = run_step(verify, tmp_path, env)
    assert result.returncode == 0 and "DCO check passed for 1 commit(s)." in result.stdout + result.stderr


def test_no_change_run_closes_only_the_stale_bot_ledger_pr(tmp_path):
    # #4587 (failed 12-16 screen refresh) stayed open while later runs found main current.
    close = next((s for s in ledger_steps() if "gh pr close" in s.get("run", "")), None)
    assert close is not None, "a no-change run leaves an earlier run's ledger PR open"
    assert close["if"] == "github.ref == 'refs/heads/main' && steps.reconcile.outputs.data_changed == 'false'"
    bot = {"login": "app/github-actions", "is_bot": True}
    prs = [{"number": 4587, "author": bot, "isCrossRepository": False},
           {"number": 11, "author": bot, "isCrossRepository": True},
           {"number": 12, "author": {"login": "someone", "is_bot": False}, "isCrossRepository": False}]
    (tmp_path / "prs.json").write_text(json.dumps(prs))
    gh = tmp_path / "gh"
    # Emulate gh's --jq on the canned list; log every call.
    gh.write_text(f'''#!/bin/bash
echo "$*" >> calls.log
if [[ "$1 $2" == "pr list" ]]; then
  [[ "$*" == *"--head {BRANCH} --base main --state open"* ]] || exit 98
  while [[ $# -gt 0 && "$1" != --jq ]]; do shift; done
  exec jq -r "$2" prs.json
fi
[[ "$1 $2" == "pr close" ]] || exit 99
''')
    gh.chmod(0o755)
    env = {"PATH": f"{tmp_path}:/usr/bin:/bin", "GITHUB_REPOSITORY": REPO, "RUNNER_TEMP": str(tmp_path),
           "RUN_URL": "https://github.com/example/skippercast/actions/runs/1"}
    result = run_step(close, tmp_path, env)
    assert result.returncode == 0, result.stderr
    closes = [line for line in (tmp_path / "calls.log").read_text().splitlines() if line.startswith("pr close")]
    assert len(closes) == 1 and closes[0].startswith(f"pr close 4587 --repo {REPO} --comment Stale: seafloor run ")
    assert "actions/runs/1" in closes[0]
