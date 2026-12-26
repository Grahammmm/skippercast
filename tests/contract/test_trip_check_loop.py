"""The manual saved-trip fallback reads all pages once, independently of feed publication."""
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest
from unittest import mock

from scripts import check_saved_trips
from tests._support import ROOT


def run_block(block):
    """Extract one literal workflow shell step without a YAML dependency."""
    return textwrap.dedent(block.split('        run: |\n', 1)[1].split('\n      - ', 1)[0])


def run_shell(script, mocks, **values):
    """Exercise the actual workflow shell with offline commands and task-local files."""
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        path, log, summary = root / 'step.sh', root / 'log', root / 'summary'
        path.write_text(textwrap.dedent(mocks) + '\n' + script)
        env = dict(os.environ, TEST_LOG=str(log), GITHUB_STEP_SUMMARY=str(summary),
                   GITHUB_SERVER_URL='https://example.invalid', GITHUB_REPOSITORY='fixture/repo',
                   GITHUB_RUN_ID='1', **values)
        result = subprocess.run(['bash', '-e', '-o', 'pipefail', str(path)], env=env,
                                capture_output=True, text=True, timeout=10)
        return result, log.read_text() if log.exists() else '', summary.read_text() if summary.exists() else ''


class LiveWorkflowTests(unittest.TestCase):
    def setUp(self):
        import yaml

        self.workflow = yaml.safe_load((ROOT / '.github/workflows/live-conditions.yml').read_text())
        self.notify = self.workflow['jobs']['notify']

    def test_one_dispatch_runs_the_direct_check_once_without_a_publisher(self):
        # test_feed_workflows pins dispatch, checkout and permissions. A second
        # run step or matrix could still deliver the same manual check twice.
        self.assertEqual(set(self.workflow['jobs']), {'notify'})
        self.assertNotIn('needs', self.notify)
        self.assertNotIn('strategy', self.notify)
        commands = [step['run'] for step in self.notify['steps'] if 'run' in step]
        self.assertEqual(commands, ['python scripts/check_saved_trips.py'])

    def test_another_dispatch_cannot_interrupt_a_page_walk(self):
        self.assertEqual(self.workflow['concurrency'], {'group': 'saved-trip-check', 'cancel-in-progress': False})
        self.assertEqual(self.notify['timeout-minutes'], 15)

    def test_scheduler_identity_still_names_this_workflow(self):
        # job-auth.js pins workflow_ref to this file, so trip checks must stay in it.
        policy = json.loads((ROOT / 'deployments' / 'production.json').read_text())
        self.assertEqual(policy['scheduler']['workflow'], '.github/workflows/live-conditions.yml')


class RulesAlarmWorkflowTests(unittest.TestCase):
    REGIONS = ('morro-bay', 'cambria-san-simeon', 'south-big-sur-san-simeon',
               'big-sur-coast', 'monterey-point-sur', 'point-arguello-conception')
    MOCKS = '''
        node() {
          printf 'probe|%s\\n' "$3" >> "$TEST_LOG"
          echo "region: $3"
          if [ "$3" = "$FAIL_REGION" ]; then return "$PROBE_EXIT"; fi
        }
        gh() {
          printf 'gh|%s\\n' "$*" >> "$TEST_LOG"
          if [ "$1 $2" = 'issue list' ]; then
            if [ "$LIST_FAIL" = 1 ]; then return 1; fi
            if [ "$EXISTING" = 1 ]; then echo 42; fi
          fi
        }
    '''

    def run_rules(self, expect_exit=0, **values):
        workflow = (ROOT / '.github/workflows/feed-freshness.yml').read_text()
        step = workflow.split('      - name: Probe the rules card and alert once when it is blank\n', 1)[1]
        defaults = dict(FAIL_REGION='', PROBE_EXIT='3', EXISTING='0', LIST_FAIL='0')
        defaults.update(values)
        result, log, summary = run_shell(run_block(step), self.MOCKS, **defaults)
        self.assertEqual(result.returncode, expect_exit, result.stderr)
        # A failed issue call is an undelivered alarm; only that fails the run (SCA-310).
        self.assertEqual('::error title=Fishing rules alarm::' in result.stdout, bool(expect_exit))
        self.assertEqual([line.split('|')[1] for line in log.splitlines() if line.startswith('probe|')],
                         list(self.REGIONS))
        self.assertTrue(all(region in summary for region in self.REGIONS))
        return log

    def test_any_missing_region_or_crash_opens_one_aggregate_issue(self):
        for region, code in ((self.REGIONS[0], '3'), (self.REGIONS[2], '3'),
                             (self.REGIONS[-1], '3'), (self.REGIONS[1], '1'), (self.REGIONS[3], '127')):
            with self.subTest(region=region, exit=code):
                log = self.run_rules(FAIL_REGION=region, PROBE_EXIT=code)
                self.assertEqual(log.count('gh|issue create'), 1)
                self.assertNotIn('gh|issue close', log)
                self.assertIn(f'{region} (probe exit {code})', log)

    def test_existing_issue_is_refreshed_not_closed_by_healthy_regions(self):
        log = self.run_rules(FAIL_REGION=self.REGIONS[0], EXISTING='1')
        self.assertEqual(log.count('gh|issue edit 42'), 1)
        self.assertNotIn('gh|issue create', log)
        self.assertNotIn('gh|issue close', log)

    def test_only_all_six_healthy_closes_the_issue(self):
        log = self.run_rules(EXISTING='1')
        self.assertEqual(log.count('gh|issue close 42'), 1)
        self.assertNotIn('gh|issue create', log)
        self.assertNotIn('gh|issue edit', log)

    def test_issue_list_failure_cannot_create_a_duplicate(self):
        log = self.run_rules(expect_exit=1, FAIL_REGION=self.REGIONS[0], LIST_FAIL='1')
        self.assertNotIn('gh|issue create', log)
        self.assertNotIn('gh|issue close', log)


class TokenScopeTests(unittest.TestCase):
    """Data jobs prefer the R2-only token; only the deploy uses the broad Cloudflare token alone."""

    def test_data_workflows_prefer_the_r2_publish_token(self):
        for name in ('daily-data.yml', 'seafloor.yml'):
            text = (ROOT / '.github' / 'workflows' / name).read_text()
            self.assertIn('CLOUDFLARE_API_TOKEN: ${{ secrets.R2_PUBLISH_TOKEN || secrets.CLOUDFLARE_API_TOKEN }}', text, name)
            self.assertNotIn('CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}', text, name)

    def test_deploy_keeps_the_full_token(self):
        # Worker deploy/rollback keep their original credential. Giving STAGE a
        # broad fallback or moving the R2 token to job env would widen exposure.
        import yaml

        text = (ROOT / '.github' / 'workflows' / 'deploy-cloudflare.yml').read_text()
        workflow = yaml.safe_load(text)
        jobs = workflow['jobs']
        broad, narrow = 'CLOUDFLARE_API_TOKEN', 'R2_PUBLISH_TOKEN'
        privileged = {
            'deploy': [
                'Require a smoke-test address before deploying',
                'Read the commit production serves',
                'Back up D1, migrate and deploy',
                'Smoke-test and promote the uploaded Worker',
                'Roll back after a failed smoke test',
            ],
            'rollback': ['Roll back to a Worker version from a different commit'],
            'import_rules': ['Apply the review-only dated rules batch'],
        }
        for name, allowed in privileged.items():
            job = jobs[name]
            self.assertNotIn(broad, repr(job.get('env', {})), name)
            self.assertNotIn(narrow, repr(job), name)
            consumers = []
            for step in job['steps']:
                if step.get('name') in allowed:
                    self.assertEqual(step['env'][broad], '${{ secrets.CLOUDFLARE_API_TOKEN }}', name)
                    self.assertEqual(step['env']['CLOUDFLARE_ACCOUNT_ID'], '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}', name)
                    consumers.append(step['name'])
                else:
                    self.assertNotIn(broad, repr(step), step.get('name', name))
                    self.assertNotIn('secrets.CLOUDFLARE_ACCOUNT_ID', repr(step), step.get('name', name))
            self.assertEqual(consumers, allowed, name)

        stage = jobs['stage_relief']
        final = stage['steps'][-1]
        self.assertEqual(final['run'], 'python3 -I .stage-controller/scripts/relief/stage_release.py')
        self.assertEqual(final['env'].get(narrow), '${{ secrets.R2_PUBLISH_TOKEN }}')
        # Only the final env key and its exact secret reference may mention it.
        # Check source and parsed uses (including inherited YAML aliases).
        self.assertEqual(text.count(narrow), 2)
        self.assertEqual(repr(workflow).count(narrow), 2)
        self.assertNotIn(broad, repr(stage))
        self.assertNotIn(broad, repr(workflow.get('env', {})))


class PagesTest(unittest.TestCase):
    def test_the_first_page_is_asked_for_without_a_cursor(self):
        # The endpoint refuses any cursor that isn't text (tests/test_job_cursor.mjs).
        sent, pages = [], [{'next_cursor': 'pat'}, {'next_cursor': 'stopped:0'}, {'next_cursor': None}]

        def answer(request, timeout):
            if request.data is None:
                return io.BytesIO(json.dumps({'value': 'made-up'}).encode())
            sent.append(json.loads(request.data))
            return io.BytesIO(json.dumps({'checked': 1, 'changes': 0, 'delivered': 0, 'held': 0, 'in_app': 0, **pages[len(sent) - 1]}).encode())

        with tempfile.TemporaryDirectory() as folder, mock.patch.object(check_saved_trips, 'urlopen', answer), mock.patch.dict(os.environ, {
                'ACTIONS_ID_TOKEN_REQUEST_URL': 'https://example.test/?a=1', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN': 'made-up', 'GITHUB_STEP_SUMMARY': os.path.join(folder, 'summary')}):
            check_saved_trips.main()
        self.assertEqual(sent, [{}, {'cursor': 'pat'}, {'cursor': 'stopped:0'}])

    def pages(self, cursors, seconds=0):
        """What the fallback asks for, and with which token, when the pages answer with these cursors and take so long."""
        tokens, asked, clock = [], [], [1000.0]

        def answer(request, timeout):
            if request.data is None:
                tokens.append(f'made-up-{len(tokens)}')
                return io.BytesIO(json.dumps({'value': tokens[-1]}).encode())
            asked.append((json.loads(request.data).get('cursor'), request.get_header('Authorization')))
            clock[0] += seconds
            page = {'checked': 1, 'changes': 0, 'delivered': 0, 'held': 0, 'in_app': 0, 'next_cursor': cursors(len(asked))}
            return io.BytesIO(json.dumps(page).encode())

        with tempfile.TemporaryDirectory() as folder, mock.patch.object(check_saved_trips, 'urlopen', answer), \
                mock.patch.object(check_saved_trips.time, 'monotonic', lambda: clock[0]), mock.patch.dict(os.environ, {
                'ACTIONS_ID_TOKEN_REQUEST_URL': 'https://example.test/?a=1', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN': 'made-up', 'GITHUB_STEP_SUMMARY': os.path.join(folder, 'summary')}):
            try:
                check_saved_trips.main()
            except RuntimeError as error:
                return asked, str(error)
        return asked, None

    def test_all_pages_are_read_however_many_with_a_new_token_in_time(self):
        # With email on a page can hold a single trip.
        asked, error = self.pages(lambda n: str(n) if n < 6030 else None)
        self.assertIsNone(error)
        self.assertEqual([cursor for cursor, _ in asked], [None, *map(str, range(1, 6030))])
        self.assertEqual([token for _, token in asked], [f'Bearer made-up-{n // 25}' for n in range(6030)])

    def test_slow_pages_get_a_new_token_before_the_old_one_ends(self):
        asked, error = self.pages(lambda n: str(n) if n < 40 else None, seconds=55)
        self.assertIsNone(error)
        self.assertEqual([token for _, token in asked], [f'Bearer made-up-{n // 6}' for n in range(40)])

    def test_pages_that_stay_in_one_place_end(self):
        asked, error = self.pages(lambda n: 'stopped:7')
        self.assertIn('no longer moves on', error)
        self.assertLess(len(asked), 110)


if __name__ == '__main__':
    unittest.main()
