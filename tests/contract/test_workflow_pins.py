"""Every third-party GitHub Action is pinned to a full commit SHA.

A tag such as @v7 can be moved by whoever controls the action's repository, so an
unpinned `uses:` lets code we never reviewed run with our secrets. Dependabot keeps
the pinned SHAs current (with a `# vX.Y.Z` comment), so pinning costs nothing.
"""
import re
import unittest

import yaml

from tests._support import ROOT


USES = re.compile(r'^\s*-?\s*uses:\s*(\S+)', re.M)


class WorkflowPinTests(unittest.TestCase):
    def test_ci_checks_each_pr_and_main_without_duplicate_branch_pushes(self):
        ci = (ROOT / '.github/workflows/ci.yml').read_text()
        header = ci.split('permissions:', 1)[0]
        self.assertRegex(header, r'\n  push:\n    branches: \[main\]\n  pull_request:\n')
        self.assertIn('\n  workflow_dispatch:\n', header)
        # Required job names and full test layers remain available on every PR.
        for name in ('survey-science', 'e2e', 'check'):
            self.assertRegex(ci, rf'\n  {name}:\n')

    def test_main_reruns_cannot_replace_pending_new_tips(self):
        ci = yaml.safe_load((ROOT / '.github/workflows/ci.yml').read_text())
        # Only new main tips share the pending slot; an older rerun could evict the newest tip.
        concurrency = ci['concurrency']
        self.assertEqual(' '.join(concurrency['group'].split()),
                         "${{ (github.event_name == 'push' && github.ref == 'refs/heads/main') "
                         "&& ((github.run_attempt == '1' && format('ci-main-{0}', github.ref)) "
                         "|| format('ci-main-rerun-{0}-{1}', github.run_id, github.run_attempt)) "
                         "|| format('{0}-{1}-{2}', github.workflow, github.event_name, "
                         "github.event.pull_request.number || github.run_id) }}")
        # The unchanged fallback scopes PRs to their number and other events to their run ID.
        self.assertEqual(concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}")
        publication = (ROOT / '.github/workflows/seafloor.yml').read_text()
        self.assertIn('group: seafloor-publication', publication)
        self.assertIn('cancel-in-progress: false', publication)

    def test_draft_skip_cannot_satisfy_required_survey_context(self):
        # A skipped job under the bare required name counts as passing without running the gate.
        ci = yaml.safe_load((ROOT / '.github/workflows/ci.yml').read_text())
        gate = ci['jobs']['survey-science']
        name = ' '.join(gate.get('name', 'survey-science').split())
        self.assertNotEqual(name, 'survey-science', 'a draft skip must not report the required name')
        branches = re.fullmatch(
            r"\$\{\{ github.event_name == 'pull_request' && github.event.pull_request.draft == true"
            r" && '([^']+)' \|\| '([^']+)' \}\}", name,
        )
        assert branches is not None, name
        draft_name, active_name = branches.groups()
        for event, draft in [('pull_request', True), ('pull_request', False),
                             ('push', None), ('merge_group', None), ('schedule', None),
                             ('workflow_dispatch', None)]:
            with self.subTest(event=event, draft=draft):
                if event == 'pull_request' and draft:
                    self.assertNotEqual(draft_name, 'survey-science')
                else:
                    self.assertEqual(active_name, 'survey-science')
        self.assertEqual(gate['needs'], ['changes', 'survey-tests', 'check'])
        self.assertEqual(gate['if'], "${{ !cancelled() && (github.event_name != 'pull_request' "
                         "|| github.event.pull_request.draft == false) }}")

    def test_each_check_suite_runs_on_one_python_of_the_matrix(self):
        # A step tied to a Python that left the matrix never runs, and the job stays green.
        check = yaml.safe_load((ROOT / '.github/workflows/ci.yml').read_text())['jobs']['check']
        tied = {step.get('name'): re.findall(r"matrix\.python == '([^']+)'", step.get('if', ''))
                for step in check['steps']}
        self.assertLessEqual({leg for legs in tied.values() for leg in legs},
                             set(check['strategy']['matrix']['python']))
        for suite in ('Python tests without GIS packages', 'Forecast handling and GPX checks',
                      'Node tests that start Python'):
            self.assertEqual(len(tied[suite]), 1, suite)

    def test_actions_are_pinned_to_commit_shas(self):
        unpinned = []
        for path in sorted((ROOT / '.github/workflows').glob('*.y*ml')):
            for ref in USES.findall(path.read_text()):
                if ref.startswith(('./', 'docker://')):
                    continue
                if not re.fullmatch(r'[\w.-]+/[\w./-]+@[0-9a-f]{40}', ref):
                    unpinned.append(f'{path.name}: {ref}')
        self.assertEqual(unpinned, [], 'pin these actions to a full commit SHA with a # vX.Y.Z comment')

    def test_bot_pull_requests_get_required_checks(self):
        # A pull request opened with the default GITHUB_TOKEN starts no
        # pull_request workflows, so the required survey-science check never
        # runs on it (#106). Such workflows must dispatch Offline checks on the
        # branch they propose, which needs `actions: write`.
        ci = (ROOT / '.github/workflows/ci.yml').read_text()
        self.assertRegex(ci.split('permissions:', 1)[0], r'\n  workflow_dispatch:', 'ci.yml must accept workflow_dispatch')
        for path in sorted((ROOT / '.github/workflows').glob('*.y*ml')):
            text = path.read_text()
            for match in re.finditer(r'uses:\s*peter-evans/create-pull-request@\S+.*?\n\s+with:\n((?:\s{10,}.*\n)+)', text):
                block = match.group(1)
                if re.search(r'^\s+token:', block, re.M):
                    continue
                branch = re.search(r'^\s+branch:\s*(\S+)', block, re.M).group(1)
                with self.subTest(workflow=path.name, branch=branch):
                    dispatch = f'gh workflow run ci.yml --repo "$GITHUB_REPOSITORY" --ref {branch}'
                    self.assertTrue(dispatch in text, f'dispatch Offline checks after opening the PR: {dispatch}')
                    self.assertTrue(re.search(r'\n\s+actions: write\n', text), 'the dispatching job needs actions: write')


class RunnerSwitchTests(unittest.TestCase):
    """Public workflows never target the private runner fleet."""

    def test_workflow_runner_assignments(self):
        # Match the exact job, not the whole file: only this audit needs macOS.
        macos_job = ('research-substrate.yml', 'audit')
        macos_jobs = []
        for path in sorted((ROOT / '.github/workflows').iterdir()):
            if path.suffix not in ('.yml', '.yaml'):
                continue
            for job_id, job in yaml.safe_load(path.read_text())['jobs'].items():
                if 'runs-on' not in job and 'uses' in job:
                    continue  # Reusable workflow calls have no runner of their own.
                identity = (path.name, job_id)
                runner = job.get('runs-on')
                if runner == 'macos-latest':
                    macos_jobs.append(identity)
                expected = 'macos-latest' if identity == macos_job else 'ubuntu-latest'
                with self.subTest(workflow=path.name, job=job_id):
                    self.assertEqual(runner, expected, f'expected literal {expected}')
        self.assertEqual(macos_jobs, [macos_job])

    def test_no_private_runner_references_in_github(self):
        # Catch runner selectors copied into composite actions or workflow env,
        # even when the jobs themselves are still on GitHub-hosted runners.
        forbidden = re.compile(
            rb'''self-hosted|\bvars\s*(?:\.\s*|\[\s*['"])[a-z0-9_]*runner[a-z0-9_]*'''
            rb'|ci_self_hosted_ready', re.I,
        )
        matches = []
        for path in sorted((ROOT / '.github').rglob('*')):
            if not path.is_file():
                continue
            text = path.read_bytes()
            for match in forbidden.finditer(text):
                number = text.count(b'\n', 0, match.start()) + 1
                matches.append(f'{path.relative_to(ROOT)}:{number}: {match[0].decode()!r}')
        self.assertEqual(matches, [])

    def test_ci_uses_job_local_pnpm_and_installs_browser_dependencies(self):
        ci = (ROOT / '.github/workflows/ci.yml').read_text()
        setups = re.findall(r'uses: pnpm/action-setup@[^\n]*\n((?:\s+[^\n]*\n)+?)(?=\s+- )', ci)
        self.assertEqual(len(setups), 2)
        for block in setups:
            self.assertIn('dest: ${{ runner.temp }}/setup-pnpm', block, 'pnpm/action-setup needs a per-job install dir')
        installs = re.findall(r'(?:if: ([^\n]+)\n\s+)?run: pnpm exec playwright install ([^\n]+)', ci)
        self.assertEqual(installs, [('', '--with-deps chromium')], 'CI must install Chromium and its system dependencies unconditionally')

    def test_browser_installs_first_ensure_the_ubuntu_archive(self):
        # Some hosted VMs start with no Ubuntu archive in apt's sources (CI run 48548166825 e2e (4)).
        for name in ('ci.yml', 'e2e-timing.yml'):
            found = 0
            for job in yaml.safe_load((ROOT / '.github/workflows' / name).read_text())['jobs'].values():
                runs = [step.get('run', '') for step in job.get('steps', [])]
                for index, run in enumerate(runs):
                    if run.startswith('pnpm exec playwright install --with-deps'):
                        found += 1
                        with self.subTest(workflow=name):
                            self.assertGreater(index, 0)
                            self.assertEqual(runs[index - 1], 'sh scripts/ensure_ubuntu_apt_source.sh')
            self.assertGreaterEqual(found, 1, name)  # ci.yml shares one anchored step list across its e2e jobs


if __name__ == '__main__':
    unittest.main()
