"""SC-09: pull requests that change web dependencies run the production audit before merge.

The audit step in ci.yml is extracted and run in a throwaway git repository with a fake
`pnpm`, so the test checks what the step actually does on each event, not only its text.
"""

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from tests._support import ROOT

STEP_NAME = "Production dependencies have no high or critical advisories"
AUDIT_ARGS = "audit --prod --audit-level high"
# The step's whole `if:`: one matrix leg, with no event filter (the script selects PRs).
STEP_CONDITION = "matrix.python == '3.13'"  # determinism-ok: ci.yml matrix key text, not the running interpreter


def _audit_step():
    """Return the step's `if:` expression and `run:` script from ci.yml."""
    lines = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8").splitlines()
    start = next(i for i, line in enumerate(lines) if line.strip() == f"- name: {STEP_NAME}")
    indent = len(lines[start]) - len(lines[start].lstrip()) + 2
    condition, script = None, None
    i = start + 1
    while i < len(lines) and (not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip()) >= indent):
        stripped = lines[i].strip()
        if stripped.startswith("if:"):
            condition = stripped[len("if:"):].strip()
        elif stripped.startswith("run:"):
            value = stripped[len("run:"):].strip()
            if value == "|":
                body = []
                i += 1
                while i < len(lines) and (not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip()) > indent):
                    body.append(lines[i][indent + 2:])
                    i += 1
                script = "\n".join(body).rstrip() + "\n"
                continue
            script = value + "\n"
        i += 1
    if script is None:
        raise AssertionError(f"Expected a run: script in the {STEP_NAME!r} step")
    return condition, script


class AuditStepTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.condition, cls.script = _audit_step()
        if shutil.which("git") is None or shutil.which("bash") is None:
            raise unittest.SkipTest("git and bash are required to run the extracted step")

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="sc09-audit-")
        self.addCleanup(self._tmp.cleanup)
        tmp = Path(self._tmp.name)
        self.repo = tmp / "repo"
        self.repo.mkdir()
        bin_dir = tmp / "bin"
        bin_dir.mkdir()
        self.calls = tmp / "pnpm-calls"
        self.pnpm_exit = tmp / "pnpm-exit"
        fake = bin_dir / "pnpm"
        fake.write_text(
            "#!/bin/sh\n"
            f'echo "$*" >> "{self.calls}"\n'
            f'[ -f "{self.pnpm_exit}" ] && exit "$(cat "{self.pnpm_exit}")"\n'
            "exit 0\n"
        )
        fake.chmod(0o755)
        self.env = {
            "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
            "HOME": str(tmp),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@example.invalid",
        }
        self._git("init", "-q")
        for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "README.md"):
            (self.repo / name).write_text("base\n")
        self._git("add", "-A")
        self._git("commit", "-q", "-m", "base")

    def _git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, env=self.env, check=True, capture_output=True)

    def _change(self, name):
        (self.repo / name).write_text("changed\n")
        self._git("add", "-A")
        self._git("commit", "-q", "-m", f"change {name}")

    def _run(self, event):
        result = subprocess.run(
            ["bash", "-e", "-c", self.script],
            cwd=self.repo,
            env={**self.env, "GITHUB_EVENT_NAME": event},
            capture_output=True,
            text=True,
        )
        calls = self.calls.read_text().splitlines() if self.calls.exists() else []
        return result.returncode, calls

    def test_step_is_not_excluded_from_pull_requests(self):
        self.assertEqual(self.condition, STEP_CONDITION)

    def test_pull_request_changing_dependency_files_runs_the_audit(self):
        for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"):
            with self.subTest(name=name):
                self.calls.unlink(missing_ok=True)
                self._change(name)
                code, calls = self._run("pull_request")
                self.assertEqual((code, calls), (0, [AUDIT_ARGS]))

    def test_pull_request_failing_audit_fails_the_step(self):
        self._change("pnpm-lock.yaml")
        self.pnpm_exit.write_text("1\n")
        code, calls = self._run("pull_request")
        self.assertNotEqual(code, 0)
        self.assertEqual(calls, [AUDIT_ARGS])

    def test_pull_request_without_dependency_change_skips_the_audit(self):
        self._change("README.md")
        self.assertEqual(self._run("pull_request"), (0, []))

    def test_unreadable_diff_runs_the_audit(self):
        # Only one commit: HEAD^1 does not exist, so the selector fails closed.
        self.assertEqual(self._run("pull_request"), (0, [AUDIT_ARGS]))

    def test_other_events_always_run_the_audit(self):
        self._change("README.md")
        for event in ("push", "merge_group", "schedule", "workflow_dispatch"):
            with self.subTest(event=event):
                self.calls.unlink(missing_ok=True)
                self.assertEqual(self._run(event), (0, [AUDIT_ARGS]))


if __name__ == "__main__":
    unittest.main()
