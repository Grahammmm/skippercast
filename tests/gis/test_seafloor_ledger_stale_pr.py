"""A no-change seafloor run closes an earlier bot ledger PR only when it proves the PR superseded.

The close is a leased delete of the PR's head branch against a real git remote, so the
competing-writer interleavings below run against git's own server-side ref check.
"""
import json
import os
import subprocess
import sys

import pytest
import yaml

from tests._support import ROOT

REPO = "example/skippercast"
BRANCH = "codex/seafloor-ledger-refresh"
REF = f"refs/heads/{BRANCH}"
RUN_URL = "https://github.com/example/skippercast/actions/runs/1"
BOT = {"login": "app/github-actions", "is_bot": True}
GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@example.invalid", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}


def ledger(tier2_a, tier2_b):
    rows = [{"id": "north-r01", "region": "north", "tier1_km2": 1.0, "tier2_km2": tier2_a, "last_survey_run": "x"},
            {"id": "south-r01", "region": "south", "tier1_km2": 1.0, "tier2_km2": tier2_b, "last_survey_run": "y"}]
    return {"schema_version": 1, "scope": "central-coast", "reaches": rows,
            "totals": {"tier2_km2": tier2_a + tier2_b}}


def close_step():
    steps = yaml.load((ROOT / ".github/workflows/seafloor.yml").read_text(), Loader=yaml.BaseLoader)["jobs"]["ledger"]["steps"]
    return next(s for s in steps if "seafloor_stale_ledger_pr.py" in s.get("run", ""))


def git(*args, cwd):
    env = {**os.environ, **GIT_ENV}
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


def hook(origin, name, body):
    path = origin / "hooks" / name
    path.write_text("#!/bin/bash\n" + body + "\n")
    path.chmod(0o755)


def replay(tmp_path, *, pr_ledger, batch, failures=(), publication="success", writer=None, comment_fails=False):
    """Run the real workflow step against a real git remote with only gh stubbed.

    writer: when a competing push of head B lands - 'listed' (after the PR list, before
    the delete), 'in-push' (inside the delete, after git advertised A), 'after' (right
    after the delete) - or 'no-remote' (the delete cannot reach the remote).
    Returns (gh calls, the branch's final head or None, A, B, step stdout).
    """
    step = close_step()
    assert step["if"] == "github.ref == 'refs/heads/main' && steps.reconcile.outputs.data_changed == 'false'"
    assert step["env"]["PUBLICATION_RESULT"] == "${{ needs.publish.result }}"
    origin = tmp_path / "origin.git"
    seed = tmp_path / "seed"
    work = tmp_path / "work"
    git("init", "-q", "--bare", str(origin), cwd=tmp_path)
    git("init", "-q", str(seed), cwd=tmp_path)
    git("commit", "-q", "--allow-empty", "-m", "A", cwd=seed)
    head_a = git("rev-parse", "HEAD", cwd=seed)
    git("commit", "-q", "--allow-empty", "-m", "B", cwd=seed)
    head_b = git("rev-parse", "HEAD", cwd=seed)
    git("push", "-q", str(origin), f"HEAD:refs/heads/b-source", f"{head_a}:{REF}", cwd=seed)
    move = f"env -u GIT_QUARANTINE_PATH git --git-dir={origin} update-ref {REF} {head_b}"
    if writer == "in-push":
        hook(origin, "pre-receive", move)
    if writer == "after":
        hook(origin, "post-receive", move)
    git("init", "-q", str(work), cwd=tmp_path)
    git("remote", "add", "origin", str(tmp_path / "gone.git") if writer == "no-remote" else str(origin), cwd=work)
    (work / "scripts").symlink_to(ROOT / "scripts")
    (work / "dist/data").mkdir(parents=True)
    (work / "dist/data/seafloor-ledger.json").write_text(json.dumps(ledger(76.5, 3.0)))
    (work / "var/seafloor").mkdir(parents=True)
    (work / "var/seafloor/matrix.json").write_text(json.dumps({"include": [{"reach": r, "region": r[:5]} for r in batch]}))
    (work / "var/seafloor/published.json").write_text(json.dumps({"failures": list(failures)}))
    prs = [{"number": 4587, "author": BOT, "isCrossRepository": False, "headRefOid": head_a},
           {"number": 11, "author": BOT, "isCrossRepository": True, "headRefOid": head_a},
           {"number": 12, "author": {"login": "someone", "is_bot": False}, "isCrossRepository": False, "headRefOid": head_a}]
    (tmp_path / "prs.json").write_text(json.dumps(prs))
    (tmp_path / f"ledger-{head_a}.json").write_text(json.dumps(pr_ledger))
    bindir = tmp_path / "bin"
    bindir.mkdir()
    shim = bindir / "python"  # a symlink would lose the virtualenv's site-packages
    shim.write_text(f'#!/bin/bash\nexec "{sys.executable}" "$@"\n')
    shim.chmod(0o755)
    gh = bindir / "gh"
    gh.write_text(f'''#!/bin/bash
echo "$*" >> {tmp_path}/calls.log
case "$1 $2" in
  "pr list") [[ "$*" == "pr list --repo {REPO} --head {BRANCH} --base main --state open "* ]] || exit 98
             cat {tmp_path}/prs.json; {move if writer == "listed" else ":"} ;;
  "api -H") cat "{tmp_path}/ledger-${{4##*ref=}}.json" ;;
  "pr comment") {"exit 1" if comment_fails else ":"} ;;
  *) exit 99 ;;
esac
''')
    gh.chmod(0o755)
    env = {"PATH": f"{bindir}:/usr/bin:/bin", "PYTHONPATH": f"{ROOT / 'src'}:{ROOT}", "GITHUB_REPOSITORY": REPO,
           "RUN_URL": RUN_URL, "PUBLICATION_RESULT": publication, "HOME": str(tmp_path), **GIT_ENV}
    script = tmp_path / "step.sh"
    script.write_text(step["run"])
    result = subprocess.run(["bash", "-eo", "pipefail", str(script)], cwd=work, env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    log = tmp_path / "calls.log"
    calls = log.read_text().splitlines() if log.exists() else []
    final = subprocess.run(["git", f"--git-dir={origin}", "rev-parse", "--verify", "-q", REF],
                           capture_output=True, text=True).stdout.strip() or None
    return calls, final, head_a, head_b, result.stdout


def comments(calls):
    return [c for c in calls if c.startswith("pr comment")]


def test_complete_run_closes_the_superseded_bot_pr_only(tmp_path):
    # #4587: a failed screen refresh set tier 2 to 0; a complete run re-checked that reach.
    calls, final, head_a, _, out = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"])
    assert final is None  # GitHub closes a PR whose head branch is deleted
    assert comments(calls) == [f"pr comment 4587 --repo {REPO} --body Stale: seafloor run {RUN_URL} reconciled every "
                               f"reach this PR changes at {head_a} and found main already current, so it deleted the "
                               "branch at exactly that head. A later push to the branch is a new proposal and gets a new PR."]
    assert f"api -H Accept: application/vnd.github.raw+json repos/{REPO}/contents/dist/data/seafloor-ledger.json?ref={head_a}" in calls
    assert f"Closed #4587 by deleting {BRANCH} at {head_a}." in out


def test_scoped_run_keeps_a_pr_for_another_region(tmp_path):
    # A south-only dispatch proves nothing about the pending north change.
    calls, final, head_a, _, _ = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["south-r01"])
    assert (comments(calls), final) == ([], head_a)


def test_top_level_difference_keeps_the_pr(tmp_path):
    changed = {**ledger(76.5, 3.0), "scope": "other"}
    calls, final, head_a, _, _ = replay(tmp_path, pr_ledger=changed, batch=["north-r01", "south-r01"])
    assert (comments(calls), final) == ([], head_a)


@pytest.mark.parametrize("failures,publication", [([{"reach": "north-r01", "reason": "processing-failed"}], "success"),
                                                  ([], "failure")])
def test_incomplete_run_keeps_the_pr_without_reading_it(tmp_path, failures, publication):
    calls, final, head_a, _, _ = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"],
                                        failures=failures, publication=publication)
    assert (calls, final) == ([], head_a)


@pytest.mark.parametrize("writer", ["listed", "in-push"])
def test_a_push_before_the_delete_commits_keeps_the_pr_and_its_new_head(tmp_path, writer):
    # 'in-push' moves the ref after git advertised A, so only the server's leased ref update can refuse it.
    calls, final, _, head_b, out = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"],
                                          writer=writer)
    assert (comments(calls), final) == ([], head_b)
    assert "::warning::Keeping #4587" in out


def test_a_push_after_the_delete_gets_a_fresh_branch_and_no_stale_comment_about_it(tmp_path):
    calls, final, head_a, head_b, _ = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"],
                                             writer="after")
    assert final == head_b  # recreated branch; GitHub never re-attaches it to the closed PR
    assert len(comments(calls)) == 1 and head_a in comments(calls)[0] and head_b not in comments(calls)[0]


def test_unreachable_remote_closes_nothing(tmp_path):
    calls, final, head_a, _, out = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"],
                                          writer="no-remote")
    assert (comments(calls), final) == ([], head_a)
    assert "::warning::Keeping #4587" in out


def test_failed_stale_comment_after_the_delete_is_surfaced(tmp_path):
    calls, final, head_a, _, out = replay(tmp_path, pr_ledger=ledger(0.0, 3.0), batch=["north-r01", "south-r01"],
                                          comment_fails=True)
    assert final is None and len(comments(calls)) == 1
    assert f"::warning::#4587 is closed at {head_a} but the stale comment failed" in out
