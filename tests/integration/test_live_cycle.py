import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from scripts.report_conditions import summarize
from tests._support import ROOT


# Stands in for every python step of the cycle: records it and leaves the files the later steps copy.
PYTHON = '''#!/usr/bin/env bash
case "$*" in
  "scripts/refresh_regions.py live "*)
    mkdir -p var/live/regions/morro-bay; echo '{"regions": []}' > var/live/regions/index.json
    echo '{"completed_at": "now", "sources": {}, "health": {"issues": []}}' > var/live/latest.json; echo readings >> "$STEPS" ;;
  "scripts/refresh_regions.py habitat "*)
    echo '{"regions": []}' > var/live/habitat-health.json; echo habitat >> "$STEPS" ;;
  "scripts/refresh_regions.py intelligence "*)
    mkdir -p "$4/regions/morro-bay"; echo '{"regions": []}' > "$4/intelligence-health.json"
    echo "${LAYERS:-new}" > "$4/regions/morro-bay/intelligence.json"
    if [ -n "${FAIL_INTELLIGENCE:-}" ]; then echo 'intelligence failed' >> "$STEPS"; exit 1; fi
    echo intelligence >> "$STEPS" ;;
  "scripts/publish_r2.py var/live-published conditions") echo publish >> "$STEPS"; exit "${PUBLISH:-0}" ;;
esac
'''


class CycleOrderTests(unittest.TestCase):
    """The slow intelligence layers never hold back the buoy readings."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = root = Path(directory.name)
        for folder in ('scripts', 'bin', 'docs', 'var/live'):
            (root / folder).mkdir(parents=True)
        for name in ('live_cycle.sh', 'report_conditions.py'):
            shutil.copy(ROOT / 'scripts' / name, root / 'scripts')
        (root / 'scripts/publish_forecasts.sh').write_text('')
        (root / 'docs/live-conditions.md').write_text('')
        (root / 'bin/python').write_text(PYTHON)
        (root / 'bin/python').chmod(0o755)

    def run_job(self, *command, **env):
        steps = self.root / 'steps'
        steps.write_text('')
        env = {**os.environ, 'PATH': f'{self.root / "bin"}{os.pathsep}{os.environ["PATH"]}', 'STEPS': str(steps), **env}
        for name in ('FEEDS_PUBLIC_BASE', 'GITHUB_STEP_SUMMARY'):
            env.pop(name, None)
        done = subprocess.run(command, cwd=self.root, env=env, capture_output=True, text=True)
        return done.returncode, done.stdout + done.stderr, steps.read_text().splitlines()

    def cycle(self, *args, summary=False, **env):
        if summary:
            (self.root / 'var/live/intelligence-health.json').write_text('{}')
        return self.run_job('bash', 'scripts/live_cycle.sh', *args, **env)

    def test_readings_are_published_before_intelligence_starts(self):
        code, output, steps = self.cycle('--intelligence', summary=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(steps, ['readings', 'habitat', 'publish', 'intelligence', 'publish'])

    def test_first_cycle_of_a_job_publishes_without_an_intelligence_summary(self):
        code, output, steps = self.cycle()
        self.assertEqual(code, 0, output)
        self.assertEqual(steps, ['readings', 'habitat', 'publish', 'intelligence', 'publish'])

    def test_failed_intelligence_warns_and_keeps_the_published_readings(self):
        code, output, steps = self.cycle('--intelligence', FAIL_INTELLIGENCE='1')
        self.assertEqual(code, 0, output)
        self.assertEqual(steps, ['readings', 'habitat', 'publish', 'intelligence failed'])
        self.assertEqual(output.count('::warning title=Intelligence layers::'), 1)

    def test_a_half_finished_intelligence_run_is_never_published(self):
        layers = self.root / 'var/live-published/regions/morro-bay/intelligence.json'
        self.cycle('--intelligence', LAYERS='whole')
        code, output, steps = self.cycle('--intelligence', LAYERS='half', FAIL_INTELLIGENCE='1')
        self.assertEqual((code, steps[-1]), (0, 'intelligence failed'), output)
        self.assertEqual(self.cycle()[2], ['readings', 'habitat', 'publish'])
        self.assertEqual(layers.read_text(), 'whole\n')

    def test_a_job_without_a_good_run_yet_tries_again_and_publishes_nothing_of_the_failed_one(self):
        self.cycle('--intelligence', LAYERS='half', FAIL_INTELLIGENCE='1')
        self.assertEqual(list((self.root / 'var/live-published').rglob('intelligence*')), [])
        self.assertEqual(self.cycle()[2], ['readings', 'habitat', 'publish', 'intelligence', 'publish'])

    def test_the_build_stays_green_when_the_first_intelligence_run_of_a_job_fails(self):
        code, output, steps = self.run_job(sys.executable, '-m', 'skippercast.feed_host', '--cycle', FAIL_INTELLIGENCE='1', PYTHONPATH=str(ROOT / 'src'))
        self.assertEqual(code, 0, output)
        self.assertEqual(steps, ['readings', 'habitat', 'publish', 'intelligence failed'])
        self.assertIn('::warning title=Degraded source::intelligence-health.json was not produced', output)

    def test_a_refused_release_ends_the_build_with_its_own_status(self):
        code, _, steps = self.cycle('--intelligence', PUBLISH='3')
        self.assertEqual((code, steps), (3, ['readings', 'habitat', 'publish']))

    def test_cycle_without_intelligence_publishes_once(self):
        code, output, steps = self.cycle(summary=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(steps, ['readings', 'habitat', 'publish'])


class ReportTests(unittest.TestCase):
    def write(self, root, degraded=True):
        (root / 'regions').mkdir()
        (root / 'latest.json').write_text(json.dumps({
            'completed_at': '2026-09-27T23:56:19Z',
            'sources': {'b': {'name': 'Buoy', 'status': 'ok', 'data': {'sample_at': 'now'}}},
            'health': {'issues': ['buoy-46244-spectrum'] if degraded else []}}))
        (root / 'regions/index.json').write_text(json.dumps({'regions': [{'region_id': 'morro-bay', 'status': 'ok', 'issues': []}]}))
        for name in ('intelligence-health.json', 'habitat-health.json'):
            (root / name).write_text(json.dumps({'regions': [
                {'region_id': 'morro-bay', 'status': 'degraded', 'issues': ['sst-analysis'] if degraded else []}]}))

    def test_degraded_sources_warn_but_do_not_fail(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.write(root)
            _, failures, warnings = summarize(root, 'success')
            self.assertEqual(failures, [])
            self.assertEqual(warnings, ['buoy-46244-spectrum', 'sst-analysis'])

    def test_failed_publication_or_missing_product_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.write(root, degraded=False)
            self.assertIn('Publication was not confirmed', summarize(root, 'failure')[1])
            (root / 'habitat-health.json').unlink()
            self.assertIn('habitat-health.json was not produced', summarize(root, 'success')[1])


if __name__ == '__main__':
    unittest.main()
