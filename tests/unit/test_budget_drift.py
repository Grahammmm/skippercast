"""Budget headroom (SC-CI-2): WARN from 97%, fail only above the number, and the drift bot's arithmetic and file edits."""
import importlib.util
import json
import re
import shutil
import subprocess
import sys

import pytest
import yaml

from tests._support import ROOT

SCRIPTS = ROOT / "scripts"


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cpb = load("check_perf_budget")
bd = load("budget_drift")


def test_bot_refreshes_every_six_hours_and_dispatches_only_for_changed_prs():
    # A push trigger recreates the full-CI churn; a missing guard dispatches even for a no-op refresh.
    workflow = yaml.load((ROOT / ".github/workflows/budget-drift.yml").read_text(), Loader=yaml.BaseLoader)
    assert workflow["on"] == {"schedule": [{"cron": "17 */6 * * *"}], "workflow_dispatch": ""}
    dispatches = [
        (step.get("run"), step.get("if"))
        for job in workflow["jobs"].values()
        for step in job["steps"]
        if "gh workflow run ci.yml" in step.get("run", "")
    ]
    assert dispatches == [(
        'gh workflow run ci.yml --repo "$GITHUB_REPOSITORY" --ref bot/budget-drift',
        "steps.pr.outputs.pull-request-operation == 'created' || steps.pr.outputs.pull-request-operation == 'updated'",
    )]


@pytest.mark.parametrize("fault", [None, "moved-ref", "moved-pr", "stale-commits", "unsigned"])
def test_bot_refresh_runs_required_signoff_on_exact_head(tmp_path, fault):
    # The CI-only dispatch used to leave the required sign-off context missing.
    # Replay the workflow's actual commands with only GitHub's transport stubbed.
    workflows = ROOT / ".github/workflows"
    load_workflow = lambda name: yaml.load((workflows / name).read_text(), Loader=yaml.BaseLoader)  # noqa: E731
    steps = load_workflow("budget-drift.yml")["jobs"]["drift"]["steps"]
    dispatch = next((step for step in steps if "gh workflow run dco.yml" in step.get("run", "")), None)
    assert dispatch is not None, "Refreshed bot PR head has no dispatch for the required sign-off check"
    assert dispatch["env"]["PR"] == "${{ steps.pr.outputs.pull-request-number }}"
    assert dispatch["env"]["HEAD"] == "${{ steps.pr.outputs.pull-request-head-sha }}"
    assert dispatch["if"] == "${{ !cancelled() && (steps.pr.outputs.pull-request-operation == 'created' || steps.pr.outputs.pull-request-operation == 'updated') }}"
    dco = load_workflow("dco.yml")
    inputs = dco["on"]["workflow_dispatch"]["inputs"]
    assert {key for key, spec in inputs.items() if spec["required"] == "true"} == {"pr", "head"}
    signoff = dco["jobs"]["sign-off"]
    assert "if" not in signoff and signoff.get("name", "sign-off") == "sign-off"
    resolve, verify = [step for step in signoff["steps"] if "'workflow_dispatch'" in step.get("if", "")]
    assert resolve["id"] == "bot-pr" and resolve["if"] == "github.event_name == 'workflow_dispatch'"
    assert verify["if"] == "github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch'"
    assert resolve["env"]["HEAD"] == "${{ inputs.head }}"
    assert resolve["env"]["PR"] == "${{ inputs.pr }}"
    assert [verify["env"][key].split(" || ")[0] for key in ("BASE", "COUNT", "HEAD", "PR")] == [
        "${{ steps.bot-pr.outputs.base", "${{ steps.bot-pr.outputs.count", "${{ inputs.head", "${{ inputs.pr",
    ]

    repo, branch, head, base, old = "example/skippercast", "bot/budget-drift", "a" * 40, "b" * 40, "c" * 40
    details = {"full_name": repo, "fork": False}
    pr = {"state": "open", "head": {"ref": branch, "sha": old if fault == "moved-pr" else head, "repo": details},
          "base": {"ref": "main", "sha": base, "repo": details}, "commits": 1}
    proposal = next(step["with"] for step in steps if step.get("id") == "pr")
    assert proposal["signoff"] == "true"
    email = "41898282+github-actions[bot]@users.noreply.github.com"  # pinned action's default committer
    author = proposal["author"]
    message = "Refresh budget\n\n" if fault == "unsigned" else f"Refresh budget\n\nSigned-off-by: github-actions[bot] <{email}>"
    commit = {"sha": old if fault == "stale-commits" else head, "author": {"login": "github-actions[bot]"},
              "commit": {"author": {"name": "github-actions[bot]", "email": author.split("<")[1][:-1]}, "message": message}}
    (tmp_path / "pr.json").write_text(json.dumps(pr))
    (tmp_path / "pages.json").write_text(json.dumps([[commit]]))
    gh = tmp_path / "gh"
    gh.write_text(f'''#!/bin/bash
case "$*" in
  'workflow run dco.yml --repo {repo} --ref {branch} -f pr=7 -f head={head}') ;;
  'api repos/{repo}/pulls/7') cat pr.json ;;
  'api --paginate --slurp repos/{repo}/pulls/7/commits?per_page=100') cat pages.json ;;
  'api -H Accept: application/vnd.github.raw+json repos/{repo}/contents/scripts/check_dco.py?ref={base}') cat "$CHECKER" ;;
  *) exit 99 ;;
esac
''')
    gh.chmod(0o755)
    output = tmp_path / "outputs"
    output.touch()
    env = {"PATH": f"{tmp_path}:/usr/bin:/bin", "CHECKER": str(SCRIPTS / "check_dco.py"), "PR": "7", "HEAD": head,
           "GITHUB_REPOSITORY": repo, "GITHUB_REF": f"refs/heads/{branch}", "GITHUB_OUTPUT": str(output),
           "GITHUB_SHA": old if fault == "moved-ref" else head, "RUNNER_TEMP": str(tmp_path), "FORK": "false"}

    def run(step):
        script = tmp_path / "step.sh"
        script.write_text(step["run"])
        return subprocess.run(["bash", "-eo", "pipefail", str(script)], cwd=tmp_path, env=env, capture_output=True, text=True)

    assert run(dispatch).returncode == 0
    resolution = run(resolve)
    if fault in {"moved-ref", "moved-pr"}:
        assert resolution.returncode == (1 if fault == "moved-ref" else 4) and not output.read_text().strip()
        return
    assert resolution.returncode == 0, resolution.stderr
    env.update({key.upper(): value for key, value in (line.split("=", 1) for line in output.read_text().splitlines())})
    result = run(verify)
    expected = {None: "DCO check passed for 1 commit(s).", "unsigned": "no matching", "stale-commits": "does not match the event head"}
    assert result.returncode == (0 if fault is None else 1)
    assert expected[fault] in result.stdout + result.stderr


def test_warn_ratio_is_the_same_in_both_checkers():
    mjs = (SCRIPTS / "check_client.mjs").read_text()
    assert re.search(r"const WARN_RATIO = 0\.97;", mjs)
    assert cpb.WARN_RATIO == 0.97 == bd.WARN_RATIO


@pytest.mark.parametrize("used,status", [(0, "OK"), (9_699, "OK"), (9_700, "WARN"), (9_999, "WARN"), (10_000, "WARN"), (10_001, "OVER BUDGET")])
def test_status_thresholds(used, status):
    assert cpb.status_of(used, 10_000) == status


@pytest.mark.parametrize("measured,expected", [(305_509, 321_000), (29_488, 31_000), (1_000, 2_000), (1_904, 2_000), (1_905, 3_000)])
def test_ceiling_is_measured_plus_5_percent_rounded_up_to_1000(measured, expected):
    assert bd.ceiling_for(measured) == expected
    assert bd.ceiling_for(measured) >= measured * 1.05


def test_new_ceiling_is_never_inside_the_warn_band():
    # Otherwise the bot would reopen its own pull request on the next run.
    for measured in range(1, 5_000_000, 997):
        assert measured < bd.WARN_RATIO * bd.ceiling_for(measured) or measured < 1_000


def test_cause_is_one_plain_line():
    assert bd.clean_cause("Fix\nthe `thing`\x00\u202e\r\n  now" + "x" * 500).count("\n") == 0
    assert len(bd.clean_cause("y" * 500)) == 160
    assert bd.clean_cause("") == "main, commit not named"


def tiny_tree(tmp_path, js_bytes):
    client = tmp_path / "dist/client"
    (client / "assets").mkdir(parents=True)
    (client / ".vite").mkdir()
    (client / "assets/landing.js").write_bytes(b"a" * js_bytes)
    (client / ".vite/manifest.json").write_text(json.dumps({"landing.html": {"file": "assets/landing.js"}}))
    return tmp_path


def budget_file(tmp_path, max_bytes):
    f = tmp_path / "budget.json"
    f.write_text(json.dumps({"budgets": {"js": {"label": "Landing scripts", "kind": "first_load_js", "entry": "landing.html",
                                                "max_bytes": max_bytes, "history": [{"max_bytes": max_bytes, "reason": "start"}]}}}))
    return f


def run_check(tmp_path, f):
    return subprocess.run([sys.executable, str(SCRIPTS / "check_perf_budget.py"), "--root", str(tmp_path), "--budget", str(f)],
                          capture_output=True, text=True, env={"PATH": "/usr/bin:/bin"})


def test_a_budget_at_98_percent_passes_with_a_warning(tmp_path):
    tree = tiny_tree(tmp_path, 980)
    r = run_check(tree, budget_file(tmp_path, 1000))
    assert r.returncode == 0, r.stdout
    assert "WARN" in r.stdout and "98.0% of its budget" in r.stdout and "PASS" in r.stdout and "OVER BUDGET" not in r.stdout
    assert "::warning" not in r.stdout  # annotations only inside GitHub Actions


def test_a_budget_at_96_percent_is_quiet_and_one_byte_over_fails(tmp_path):
    tree = tiny_tree(tmp_path, 960)
    r = run_check(tree, budget_file(tmp_path, 1000))
    assert r.returncode == 0 and "WARN" not in r.stdout
    over = tmp_path / "over"
    over.mkdir()
    r = run_check(tiny_tree(over, 1001), budget_file(over, 1000))
    assert r.returncode == 1 and "OVER BUDGET: Landing scripts" in r.stdout


def test_actions_annotation(tmp_path):
    tree = tiny_tree(tmp_path, 990)
    f = budget_file(tmp_path, 1000)
    r = subprocess.run([sys.executable, str(SCRIPTS / "check_perf_budget.py"), "--root", str(tree), "--budget", str(f)],
                       capture_output=True, text=True, env={"PATH": "/usr/bin:/bin", "GITHUB_ACTIONS": "true"})
    assert r.returncode == 0 and "::warning title=Size budget near its ceiling::Landing scripts is at 99.0%" in r.stdout


@pytest.fixture
def repo_copy(tmp_path, monkeypatch):
    """The real budget files copied into tmp, so --apply edits never touch the checkout."""
    for name in ("perf-budget.json", "startup-budget.json"):
        shutil.copy(SCRIPTS / name, tmp_path / name)
    monkeypatch.setattr(bd, "PERF_FILE", tmp_path / "perf-budget.json")
    monkeypatch.setattr(bd, "STARTUP_FILE", tmp_path / "startup-budget.json")
    return tmp_path


def real_budgets():
    return json.loads((SCRIPTS / "perf-budget.json").read_text()), json.loads((SCRIPTS / "startup-budget.json").read_text())


def test_committed_budget_files_are_consistent():
    assert bd.check_files() == []


def test_client_targets_cover_precache_and_both_pages(repo_copy):
    startup = json.loads(bd.STARTUP_FILE.read_text())
    meas = {"precache": {"install": 1, "pack_shell": 2}, "bundles": {"app.html": {"js": 3, "css": 4}, "landing.html": {"js": 5, "css": 6}}}
    keys = {t["key"] for t in bd.client_targets(startup, meas)}
    assert keys == {"precache/install_raw_max", "precache/pack_shell_raw_max", "bundles/app.html/js_gzip_max", "bundles/app.html/css_gzip_max",
                    "bundles/landing.html/js_gzip_max", "bundles/landing.html/css_gzip_max"}


def test_apply_raises_only_budgets_at_97_percent_and_is_then_quiet(repo_copy, tmp_path, monkeypatch):
    startup = json.loads(bd.STARTUP_FILE.read_text())
    perf = json.loads(bd.PERF_FILE.read_text())
    pack = startup["precache"]["pack_shell_raw_max"]
    install = startup["precache"]["install_raw_max"]
    css_max = startup["bundles"]["app.html"]["css_gzip_max"]
    meas = {"precache": {"install": install // 2, "pack_shell": pack - 3},   # pack shell 3 B under its number; install far under
            "bundles": {"app.html": {"js": 10, "css": css_max + 7}}}          # app css 7 B OVER its number (main red today)
    # perf groups are measured from a built tree; stand in for the measurement
    perf_meas = {n: {"bytes": spec["max_bytes"] // 2, "files": []} for n, spec in perf["budgets"].items()}
    perf_meas["landing_js"]["bytes"] = perf["budgets"]["landing_js"]["max_bytes"] - 12
    monkeypatch.setattr(bd.cpb, "measure", lambda root, budget: perf_meas)
    props = bd.propose(tmp_path, meas, "main abc1234567")  # scheduled runs have no push subject
    assert {p["key"] for p in props} == {"landing_js", "precache/pack_shell_raw_max", "bundles/app.html/css_gzip_max"}
    bd.apply_perf(props)
    bd.apply_startup(props)

    new_perf = json.loads(bd.PERF_FILE.read_text())
    js = new_perf["budgets"]["landing_js"]
    assert js["max_bytes"] == bd.ceiling_for(perf_meas["landing_js"]["bytes"]) == js["history"][-1]["max_bytes"]
    assert "main abc1234567" in js["history"][-1]["reason"] and len(js["history"]) == len(perf["budgets"]["landing_js"]["history"]) + 1
    assert new_perf["budgets"]["app_css"] == perf["budgets"]["app_css"]  # untouched groups are byte-identical
    assert cpb.validate_budget(new_perf) == []

    text = bd.STARTUP_FILE.read_text()
    new_startup = json.loads(text)
    assert new_startup["precache"]["pack_shell_raw_max"] == bd.ceiling_for(pack - 3)
    assert new_startup["precache"]["install_raw_max"] == install
    assert new_startup["bundles"]["app.html"]["css_gzip_max"] == bd.ceiling_for(css_max + 7)
    assert new_startup["bundles"]["app.html"]["js_gzip_max"] == startup["bundles"]["app.html"]["js_gzip_max"]
    assert new_startup["bundles"]["landing.html"] == startup["bundles"]["landing.html"]
    prior_history = startup.get("drift_history", [])
    assert new_startup["drift_history"][:len(prior_history)] == prior_history
    assert sorted(e["budget"] for e in new_startup["drift_history"][len(prior_history):]) == [
        "bundles/app.html/css_gzip_max", "precache/pack_shell_raw_max",
    ]
    # Everything else in the file, including the long comments and the one-line page budgets, is untouched.
    assert new_startup["morro-bay"] == startup["morro-bay"]
    assert new_startup["precache"]["comment"] == startup["precache"]["comment"]
    assert '"landing.html": {"js_gzip_max": 184320, "css_gzip_max": 24576}' in text
    assert bd.check_files() == []

    # The same measurements against the new numbers: no more drift (the bot would not reopen its pull request).
    meas2 = {"precache": meas["precache"], "bundles": meas["bundles"]}
    assert bd.propose(tmp_path, meas2, "abc") == []


def test_a_second_drift_appends_to_the_history_in_order(repo_copy, tmp_path, monkeypatch):
    startup = json.loads(bd.STARTUP_FILE.read_text())
    pack = startup["precache"]["pack_shell_raw_max"]
    monkeypatch.setattr(bd.cpb, "measure", lambda root, budget: {n: {"bytes": 1, "files": []} for n in budget["budgets"]})
    first = bd.propose(tmp_path, {"precache": {"pack_shell": pack}}, "first")
    bd.apply_startup(first)
    mid = json.loads(bd.STARTUP_FILE.read_text())["precache"]["pack_shell_raw_max"]
    second = bd.propose(tmp_path, {"precache": {"pack_shell": mid - 1}}, "second")
    bd.apply_startup(second)
    hist = json.loads(bd.STARTUP_FILE.read_text())["drift_history"]
    assert [h["reason"].split("(")[1].split(")")[0] for h in hist[-2:]] == ["first", "second"]
    assert hist[-2]["max_bytes"] < hist[-1]["max_bytes"]
    assert json.loads(bd.STARTUP_FILE.read_text())["precache"]["pack_shell_raw_max"] == hist[-1]["max_bytes"]
    assert bd.check_files() == []


def test_a_hand_edited_number_without_a_history_entry_is_refused_once_the_bot_has_written_one(repo_copy, tmp_path, monkeypatch):
    monkeypatch.setattr(bd.cpb, "measure", lambda root, budget: {n: {"bytes": 1, "files": []} for n in budget["budgets"]})
    near = json.loads(bd.STARTUP_FILE.read_text())["precache"]["pack_shell_raw_max"] - 1
    bd.apply_startup(bd.propose(tmp_path, {"precache": {"pack_shell": near}}, "bot"))
    text = bd.STARTUP_FILE.read_text()
    bd.STARTUP_FILE.write_text(re.sub(r'("pack_shell_raw_max":\s*)\d+', r"\g<1>9999999", text))
    problems = bd.check_files()
    assert problems and "pack_shell_raw_max" in problems[0] and "drift_history" in problems[0]


def test_the_cli_check_and_missing_build_messages(tmp_path):
    ok = subprocess.run([sys.executable, str(SCRIPTS / "budget_drift.py"), "--check"], capture_output=True, text=True)
    assert ok.returncode == 0 and "consistent" in ok.stdout
    r = subprocess.run([sys.executable, str(SCRIPTS / "budget_drift.py"), "--root", str(tmp_path)], capture_output=True, text=True)
    assert r.returncode == 1 and "pnpm build" in r.stdout


def test_pull_request_body_names_every_row_and_the_rollback(repo_copy, tmp_path, monkeypatch):
    monkeypatch.setattr(bd.cpb, "measure", lambda root, budget: {n: {"bytes": 1, "files": []} for n in budget["budgets"]})
    near = json.loads(bd.STARTUP_FILE.read_text())["precache"]["pack_shell_raw_max"] - 1_000
    props = bd.propose(tmp_path, {"precache": {"pack_shell": near}}, "abc1234567 A feature")
    body = bd.body_markdown(props, "abc1234567 A feature", tmp_path)
    assert "precache/pack_shell_raw_max" in body and f"{near:,}" in body and "abc1234567 A feature" in body and "Roll back" in body


# ---- --client-measurements admission (RF0500-5)

@pytest.fixture
def cli(repo_copy, tmp_path, monkeypatch):
    """Isolated CLI: a fake build manifest and a perf measurement far over its budget, so any reached proposal would write."""
    root = tmp_path / "root"
    (root / bd.cpb.MANIFEST).parent.mkdir(parents=True)
    (root / bd.cpb.MANIFEST).write_text("{}")
    calls = []
    monkeypatch.setattr(bd.cpb, "measure", lambda r, budget: {n: {"bytes": 10**9, "files": []} for n in budget["budgets"]})
    monkeypatch.setattr(bd, "propose", lambda *a, **k: calls.append("propose") or [])
    pack = json.loads(bd.STARTUP_FILE.read_text())["precache"]["pack_shell_raw_max"]

    def run(content, *extra, name="m.json", real_propose=False):
        if real_propose:
            monkeypatch.undo()
            monkeypatch.setattr(bd, "PERF_FILE", repo_copy / "perf-budget.json")
            monkeypatch.setattr(bd, "STARTUP_FILE", repo_copy / "startup-budget.json")
            monkeypatch.setattr(bd.cpb, "measure", lambda r, budget: {n: {"bytes": 10**9, "files": []} for n in budget["budgets"]})
        path = tmp_path / name
        if isinstance(content, bytes):
            path.write_bytes(content)
        elif content is not None:
            path.write_text(content if isinstance(content, str) else json.dumps(content))
        before = (bd.PERF_FILE.read_bytes(), bd.STARTUP_FILE.read_bytes())
        body = tmp_path / "body.md"
        rc = bd.main(["--root", str(root), "--client-measurements", str(path), "--apply", "--body-out", str(body), *extra])
        return rc, path, before, body, calls, pack
    return run


BAD_CONTENT = [
    "null", "[]", "[1]", '""', '"x"', "0", "false", '{"precache":null}', '{"precache":[]}', '{"precache":[1]}', '{"precache":5}',
    '{"precache":false}', '{"bundles":null}', '{"bundles":[1]}', '{"bundles":true}', '{"bundles":{"app.html":null}}',
    '{"bundles":{"app.html":[]}}', '{"bundles":{"zzz":5}}', "{bad", "", "{\"precache\":{\"install\":NaN}}",
    '{"precache":{"install":Infinity}}', b"\xff\xfe\x00",
]
BAD_COUNTS = ["null", "true", "false", "-1", '"5"', "1.5", "NaN", "Infinity", "-Infinity"]
LEAVES = ["precache.install", "precache.pack_shell", "bundles.app.html.js", "bundles.landing.html.css"]


def leaf_doc(leaf, raw):
    if leaf.startswith("precache."):
        return '{"precache":{"%s":%s}}' % (leaf.split(".", 1)[1], raw)
    page, kind = leaf[len("bundles."):].rsplit(".", 1)
    return '{"bundles":{"%s":{"%s":%s}}}' % (page, kind, raw)


@pytest.mark.parametrize("content", BAD_CONTENT)
def test_bad_root_or_shape_exits_1_and_writes_nothing(cli, capsys, content):
    rc, path, before, body, calls, _ = cli(content)
    out = capsys.readouterr().out
    assert rc == 1 and f"CLIENT MEASUREMENTS PROBLEM: {path}:" in out
    assert calls == [] and "DRIFT" not in out and "No budget drift" not in out and "Traceback" not in out
    assert (bd.PERF_FILE.read_bytes(), bd.STARTUP_FILE.read_bytes()) == before and not body.exists()


@pytest.mark.parametrize("leaf", LEAVES)
@pytest.mark.parametrize("raw", BAD_COUNTS)
def test_bad_byte_count_names_the_field(cli, capsys, leaf, raw):
    rc, path, before, body, calls, _ = cli(leaf_doc(leaf, raw))
    out = capsys.readouterr().out
    assert rc == 1 and leaf in out and calls == [] and not body.exists()
    assert (bd.PERF_FILE.read_bytes(), bd.STARTUP_FILE.read_bytes()) == before


def test_invalid_later_entry_after_a_drifting_valid_one_applies_nothing(cli, capsys):
    pack = json.loads(bd.STARTUP_FILE.read_text())["precache"]["pack_shell_raw_max"]
    doc = {"precache": {"pack_shell": pack, "install": "9"}}
    rc, path, before, body, calls, _ = cli(doc, real_propose=True)
    assert rc == 1 and "precache.install" in capsys.readouterr().out and not body.exists()
    assert (bd.PERF_FILE.read_bytes(), bd.STARTUP_FILE.read_bytes()) == before


def test_existing_body_file_is_untouched_on_failure(cli, tmp_path, capsys):
    (tmp_path / "body.md").write_text("old body")
    rc, *_ = cli("[1]")
    assert rc == 1 and (tmp_path / "body.md").read_text() == "old body"


def test_unreadable_inputs_report_without_traceback(cli, tmp_path, capsys):
    (tmp_path / "adir").mkdir()
    for name in ("missing.json", "adir"):
        rc, path, *_ = cli(None, name=name)
        out = capsys.readouterr().out
        assert rc == 1 and f"CLIENT MEASUREMENTS PROBLEM: {path}:" in out and "Traceback" not in out


@pytest.mark.parametrize("content", ["{}", '{"precache":{},"bundles":{}}', '{"bundles":{"unknown.html":{}}}',
                                      '{"precache":{"install":0},"meta":{"x":null},"extra":[1]}',
                                      '{"bundles":{"app.html":{"js":0}}}'])
def test_valid_partial_measurements_are_accepted(cli, content):
    rc, path, _, _, calls, _ = cli(content)
    assert rc == 0 and calls == ["propose"]


def test_valid_measurement_still_proposes_and_raises(cli, capsys, tmp_path):
    # The workflow seeds this file before the CLI runs, then publishes it via body-path.
    (tmp_path / "body.md").write_text("No budget drift on main abc1234567.\n")
    pack = json.loads(bd.STARTUP_FILE.read_text())["precache"]["pack_shell_raw_max"]
    rc, _, _, body, _, _ = cli({"precache": {"pack_shell": pack}}, real_propose=True)
    out = capsys.readouterr().out
    assert rc == 0 and "DRIFT precache/pack_shell_raw_max" in out and "Applied" in out
    assert body.read_text().splitlines()[:3] == [
        "WORK: AGE-7547",
        "Spec: specs/work-flow/work/SKIPPERCAST/budget-drift-review-1222.md",
        "",
    ]


def test_check_ignores_a_bad_measurements_path(tmp_path, capsys):
    assert bd.main(["--check", "--client-measurements", str(tmp_path / "nope.json")]) == 0
    assert "consistent" in capsys.readouterr().out


# ---- non-object drift_history entries (RF1501-1)

GOOD = {"budget": "precache/pack_shell_raw_max", "max_bytes": 0, "reason": "ok"}


def set_history(entries):
    startup = json.loads(bd.STARTUP_FILE.read_text())
    startup["drift_history"] = [dict(e, max_bytes=_cur(startup)) if e is GOOD else e for e in entries]
    bd.STARTUP_FILE.write_text(json.dumps(startup))


def _cur(startup):
    return startup["precache"]["pack_shell_raw_max"]


@pytest.mark.parametrize("bad", [None, "", "x", [], [1], 7, True, False])
def test_startup_history_nonobject_entries_report_problems(repo_copy, bad):
    set_history([bad])
    problems = bd.check_files()
    assert problems and any("drift_history" in p for p in problems)


@pytest.mark.parametrize("entries", [[GOOD, None], [None, GOOD], [GOOD, None, GOOD], [GOOD, "x", [], GOOD]])
def test_startup_history_mixed_entries_do_not_hide_invalid_shape(repo_copy, entries):
    set_history(entries)
    problems = bd.check_files()
    assert len([p for p in problems if "drift_history entry needs" in p]) == sum(e is not GOOD for e in entries)


def test_startup_history_shape_error_cli_is_read_only(repo_copy, tmp_path, monkeypatch, capsys):
    set_history([GOOD, None])
    boom = lambda *a, **k: pytest.fail("must return before proposing or writing")  # noqa: E731
    for fn in ("propose", "apply_perf", "apply_startup", "body_markdown"):
        monkeypatch.setattr(bd, fn, boom)
    existing, absent = tmp_path / "existing.md", tmp_path / "absent.md"
    existing.write_bytes(b"keep")
    before = (bd.PERF_FILE.read_bytes(), bd.STARTUP_FILE.read_bytes())
    for extra in ([], ["--apply", "--body-out", str(existing)], ["--apply", "--body-out", str(absent)]):
        assert bd.main(extra or ["--check"]) == 1
        out = capsys.readouterr().out
        assert "BUDGET FILE PROBLEM" in out and "drift_history" in out and "consistent" not in out
    assert (bd.PERF_FILE.read_bytes(), bd.STARTUP_FILE.read_bytes()) == before
    assert existing.read_bytes() == b"keep" and not absent.exists()


def test_startup_history_valid_controls_preserved(repo_copy, capsys):
    for entries in ([], [GOOD], [GOOD, GOOD]):
        set_history(entries)
        assert bd.check_files() == []
        assert bd.main(["--check"]) == 0
        assert "Budget files consistent." in capsys.readouterr().out
    set_history([{"budget": "no/such", "max_bytes": 1, "reason": "r"}, {"budget": "precache/pack_shell_raw_max", "max_bytes": 1, "reason": ""}])
    assert len(bd.check_files()) == 2
