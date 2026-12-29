"""The workflows around the feeds: the hand-started trip check, the hourly alarm and the tokens. No workflow builds the live feeds."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest

from tests._support import ROOT


def jobs(workflow):
    """Top-level job blocks of a workflow file, by job id (text-level; no YAML dependency)."""
    body = workflow.split('\njobs:\n', 1)[1]
    parts = re.split(r'^  ([a-z][a-z0-9_-]*):\n', body, flags=re.M)
    return dict(zip(parts[1::2], parts[2::2]))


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
        self.text = (ROOT / '.github' / 'workflows' / 'live-conditions.yml').read_text()
        self.jobs = jobs(self.text)

    def test_manual_feed_jobs_are_main_only_and_check_out_the_main_controller(self):
        # A branch chosen in Run workflow must not select the publisher scripts.
        # Scheduled and push runs retain the event's original checkout revision.
        import yaml

        for name, job_name in (('daily-data', 'refresh'), ('live-conditions', 'notify')):
            with self.subTest(workflow=name, job=job_name):
                source = ROOT / '.github' / 'workflows' / f'{name}.yml'
                workflow = yaml.safe_load(source.read_text())
                job = workflow['jobs'][job_name]
                condition = "github.ref == 'refs/heads/main'"
                if name == 'daily-data':  # the hourly check's own request may leave the refresh out
                    condition = ("${{ !cancelled() && " + condition +
                                 " && (needs.due.result == 'skipped' || needs.due.outputs.due == 'true') }}")
                self.assertEqual(job.get('if'), condition)
                self.assertEqual(workflow['permissions'], {})
                self.assertEqual(job['permissions']['contents'], 'read' if job_name == 'notify' else 'write')
                local = [step.get('with', {}) for step in job['steps']
                         if step.get('uses', '').startswith('actions/checkout@')
                         and 'repository' not in step.get('with', {})]
                self.assertEqual(len(local), 1)
                self.assertEqual(local[0].get('ref'), 'refs/heads/main' if name == 'live-conditions' else
                                 "${{ github.event_name == 'workflow_dispatch' && 'refs/heads/main' || '' }}")

    def test_only_the_trip_check_is_left_and_only_by_hand(self):
        import yaml

        workflow = yaml.safe_load(self.text)
        self.assertEqual(workflow[True], {'workflow_dispatch': None})  # YAML reads the key `on` as true
        self.assertEqual(workflow['permissions'], {})
        self.assertEqual(set(self.jobs), {'notify'})
        self.assertEqual(workflow['jobs']['notify']['permissions'], {'contents': 'read', 'id-token': 'write'})
        self.assertNotIn('secrets.', self.text)
        self.assertIn('scripts/check_saved_trips.py', self.text)

    def test_no_workflow_builds_or_publishes_the_live_feeds(self):
        for path in sorted((ROOT / '.github' / 'workflows').glob('*.y*ml')):
            text = path.read_text()
            for command in ('live_cycle.sh', 'publish_forecasts.sh', 'skippercast.feed_host', 'publish_branch_snapshot.sh conditions',
                            'publish_branch_snapshot.sh forecasts', 'gh workflow run live-conditions.yml'):
                self.assertNotIn(command, text, path.name)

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
                "Release Chat's storage Worker",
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


if __name__ == '__main__':
    unittest.main()
