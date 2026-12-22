from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from scripts.live_loop import intelligence_due, main, next_slot
from scripts.report_conditions import summarize
from tests._support import NOW

ROOT = Path(__file__).resolve().parents[2]

# Stands in for every python step of the cycle: records it and leaves the files the later steps copy.
PYTHON = '''#!/usr/bin/env bash
case "$*" in
  "scripts/refresh_regions.py live "*)
    mkdir -p var/live/regions/morro-bay; echo '{}' > var/live/latest.json; echo readings >> "$STEPS" ;;
  "scripts/refresh_regions.py habitat "*)
    echo '{}' > var/live/habitat-health.json; echo habitat >> "$STEPS" ;;
  "scripts/refresh_regions.py intelligence "*)
    if [ -n "${FAIL_INTELLIGENCE:-}" ]; then echo 'intelligence failed' >> "$STEPS"; exit 1; fi
    echo '{}' > var/live/intelligence-health.json; echo intelligence >> "$STEPS" ;;
  scripts/check_saved_trips.py) echo trips >> "$STEPS" ;;
esac
'''
SNAPSHOT = '''if [ "$1" = --load ]; then mkdir -p "$3"; else echo publish >> "$STEPS"; fi
'''


def utc(h, m, s=0):
    return datetime(2026, 9, 27, h, m, s, tzinfo=timezone.utc)


class LiveLoopTests(unittest.TestCase):
    def test_slots_are_7_and_37_past(self):
        self.assertEqual(next_slot(utc(10, 0)), utc(10, 7))
        self.assertEqual(next_slot(utc(10, 7)), utc(10, 37))
        self.assertEqual(next_slot(utc(10, 36, 59)), utc(10, 37))
        self.assertEqual(next_slot(utc(10, 50)), utc(11, 7))
        self.assertEqual(next_slot(utc(23, 40)), datetime(2026, 9, 28, 0, 7, tzinfo=timezone.utc))

    def test_intelligence_due_by_age_or_absence(self):
        with tempfile.TemporaryDirectory() as root:
            marker = Path(root) / 'intelligence-health.json'
            now = NOW
            self.assertTrue(intelligence_due(marker, now, 55))
            marker.write_text('{}')
            fresh = (now - timedelta(minutes=54)).timestamp()
            os.utime(marker, (fresh, fresh))
            self.assertFalse(intelligence_due(marker, now, 55))
            old = (now - timedelta(minutes=56)).timestamp()
            os.utime(marker, (old, old))
            self.assertTrue(intelligence_due(marker, now, 55))


class RhythmTests(unittest.TestCase):
    def starts(self, *minutes):
        """When each cycle starts if the cycles take these minutes, from 10:07 with a budget of 100 minutes."""
        clock, starts, lengths = [utc(10, 7)], [], list(minutes)

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return clock[0]

        def cycle(_intelligence, _skip_trips):
            starts.append(f'{clock[0]:%H:%M}')
            clock[0] += timedelta(minutes=lengths.pop(0))
            return True

        def sleep(seconds):
            clock[0] += timedelta(seconds=seconds)

        with patch('scripts.live_loop.datetime', Clock), patch('scripts.live_loop.run_cycle', cycle), \
                patch('scripts.live_loop.time.sleep', sleep), patch('sys.argv', ['live_loop.py', '--budget-minutes', '100']), \
                patch.dict(os.environ, {'GITHUB_STEP_SUMMARY': ''}), redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as done:
                main()
        self.assertEqual(done.exception.code, 0)
        return starts

    def test_short_cycles_keep_the_half_hour_slots(self):
        self.assertEqual(self.starts(5, 5, 5, 5), ['10:07', '10:37', '11:07', '11:37'])

    def test_a_cycle_past_its_slot_is_followed_at_once(self):
        self.assertEqual(self.starts(32, 5, 5, 5), ['10:07', '10:39', '11:07', '11:37'])


class CycleOrderTests(unittest.TestCase):
    """The slow intelligence layers never hold back the buoy readings."""

    def cycle(self, *args, summary=False, **env):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for folder in ('scripts', 'bin', 'docs', 'var/live'):
                (root / folder).mkdir(parents=True)
            shutil.copy(ROOT / 'scripts/live_cycle.sh', root / 'scripts')
            (root / 'scripts/publish_branch_snapshot.sh').write_text(SNAPSHOT)
            for name in ('publish_forecasts.sh', 'publish_branch_r2.sh'):
                (root / 'scripts' / name).write_text('')
            (root / 'docs/live-conditions.md').write_text('')
            (root / 'bin/python').write_text(PYTHON)
            (root / 'bin/python').chmod(0o755)
            if summary:
                (root / 'var/live/intelligence-health.json').write_text('{}')
            steps = root / 'steps'
            env = {**os.environ, 'PATH': f'{root / "bin"}{os.pathsep}{os.environ["PATH"]}', 'STEPS': str(steps), **env}
            env.pop('FEEDS_PUBLIC_BASE', None)
            done = subprocess.run(['bash', 'scripts/live_cycle.sh', *args], cwd=root, env=env, capture_output=True, text=True)
            return done.returncode, done.stdout + done.stderr, steps.read_text().splitlines()

    def test_readings_are_published_before_intelligence_starts(self):
        code, output, steps = self.cycle('--intelligence', summary=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(steps, ['readings', 'habitat', 'publish', 'intelligence', 'publish', 'trips'])

    def test_first_cycle_of_a_job_publishes_without_an_intelligence_summary(self):
        code, output, steps = self.cycle('--skip-trips')
        self.assertEqual(code, 0, output)
        self.assertEqual(steps, ['readings', 'habitat', 'publish', 'intelligence', 'publish'])

    def test_failed_intelligence_warns_and_keeps_the_published_readings(self):
        code, output, steps = self.cycle('--intelligence', FAIL_INTELLIGENCE='1')
        self.assertEqual(code, 0, output)
        self.assertEqual(steps, ['readings', 'habitat', 'publish', 'intelligence failed', 'trips'])
        self.assertEqual(output.count('::warning title=Intelligence layers::'), 1)

    def test_cycle_without_intelligence_publishes_once(self):
        code, output, steps = self.cycle('--skip-trips', summary=True)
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
