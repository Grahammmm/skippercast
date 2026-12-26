"""Offline checks for the two data jobs' Linux CPython wheel locks."""
import re
import unittest

import yaml

from tests._support import ROOT


JOBS = (
    ('daily-data', 'refresh', 'sst', 'data-common.lock'),
    (None, None, 'ocean', 'forecast-tiles.lock'),  # the live feeds: deployments/feed-host/install.sh
)


def lines(path):
    return [s for line in path.read_text().splitlines() if (s := line.split('#')[0].strip())]


class DataWheelTests(unittest.TestCase):
    def test_locks_pin_every_entry_and_match_the_direct_requirements(self):
        for workflow, _, source, lock in JOBS:
            with self.subTest(workflow=workflow):
                directory = ROOT / 'requirements'
                self.assertTrue((directory / lock).is_file())
                entries = lines(directory / lock)
                if workflow is None:
                    self.assertEqual(entries.pop(0), '-r data-common.lock')
                    entries += lines(directory / 'data-common.lock')
                versions = {}
                for entry in entries:
                    match = re.fullmatch(r'([a-z0-9-]+)==([\w.]+) --hash=sha256:[a-f0-9]{64}', entry)
                    self.assertIsNotNone(match, entry)
                    name, version = match.groups()
                    self.assertNotIn(name, versions)
                    versions[name] = version
                for group in (source, 'publish'):
                    for pin in lines(ROOT / f'requirements-{group}.txt'):
                        package, version = pin.split('==')
                        self.assertEqual(versions.get(package.lower()), version, pin)

    def test_jobs_use_a_fresh_environment_before_running_the_pipeline(self):
        install = (ROOT / 'deployments/feed-host/install.sh').read_text()
        self.assertIn('pip install --require-hashes --only-binary=:all: -r "$checkout/requirements/forecast-tiles.lock"', install)
        for workflow, job, _, lock in JOBS[:1]:
            with self.subTest(workflow=workflow):
                path = ROOT / f'.github/workflows/{workflow}.yml'
                config = yaml.safe_load(path.read_text())['jobs'][job]
                self.assertEqual(config['runs-on'], 'ubuntu-latest')
                steps = config['steps']
                setup = next(i for i, step in enumerate(steps)
                             if step.get('uses', '').startswith('actions/setup-python@'))
                # determinism-ok: The locked wheels target the workflow's CPython ABI, independent of the test host.
                self.assertEqual(steps[setup]['with']['python-version'], '3.13')
                install = steps[setup + 1]
                self.assertNotIn('if', install)
                self.assertFalse(install.get('continue-on-error'))
                self.assertEqual(install['run'].splitlines(), [
                    'set -euo pipefail',
                    'env_dir=$(mktemp -d "$RUNNER_TEMP/data-python.XXXXXXXX")',
                    'python -m venv "$env_dir"',
                    f'"$env_dir/bin/python" -m pip install --require-hashes --only-binary=:all: -r requirements/{lock}',
                    'echo "$env_dir/bin" >> "$GITHUB_PATH"',
                ])
                self.assertEqual([s for s in steps if 'pip install' in s.get('run', '')], [install])
