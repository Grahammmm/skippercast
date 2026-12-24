"""Trip checks run in their own job (scripts/trip_check_loop.py runs scripts/check_saved_trips.py) and cannot fail the conditions publisher."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import io
import unittest
from unittest import mock

from scripts import check_saved_trips
from scripts.trip_check_loop import watch
from tests._support import ROOT


class Clock:
    def __init__(self):
        self.now = 0.0

    def sleep(self, seconds):
        self.now += seconds

    def __call__(self):
        return self.now


RUN = 'run-7'
PRIOR = ('run-6', 'p')  # the generation an earlier run published


def gen(cycle):
    return RUN, cycle


def run_watch(reads, finished_after=None, results=None, once=False, budget=10_000, linger=0, check_seconds=0):
    """reads: public receipt per poll, (run_id, published_at) or None when unknown."""
    clock, reads, polls, checked = Clock(), list(reads), [0], []
    results = list(results or [])

    def generation():
        return reads.pop(0) if len(reads) > 1 else reads[0]

    def finished():
        polls[0] += 1
        return finished_after is not None and polls[0] >= finished_after

    def check():
        checked.append(clock.now)
        clock.now += check_seconds
        return results.pop(0) if results else True
    counts = watch(generation=generation, run_id=RUN, finished=finished, check=check, sleep=clock.sleep,
                   clock=clock, deadline=budget, poll=60, settle=90, linger=linger, once=once)
    return counts, checked, clock.now


class WatchTests(unittest.TestCase):
    def test_checks_once_per_new_publication_after_settling(self):
        (checks, failures, unknown), checked, _ = run_watch(
            [PRIOR, PRIOR, gen('a'), gen('a'), gen('b')], finished_after=5)
        self.assertEqual((checks, failures, unknown), (2, 0, False))
        self.assertEqual(checked[0], 60 * 2 + 90)  # third read saw a, then settled

    def test_stops_when_refresh_finishes_after_checking_its_last_publication(self):
        # The refresh job published "a" and finished before the same poll read them.
        (checks, _, _), _, now = run_watch([PRIOR, gen('a')], finished_after=2)
        self.assertEqual(checks, 1)
        self.assertLess(now, 1000)

    def test_keeps_reading_for_the_linger_window_after_refresh_finishes(self):
        # An edge may serve the last generation up to a cache window after the job ends.
        for reads, expected in (([PRIOR, PRIOR, gen('a')], 1), ([PRIOR, PRIOR, PRIOR, gen('a')], 0)):
            with self.subTest(reads=len(reads)):
                (checks, _, _), _, now = run_watch(reads, finished_after=1, linger=120)
                self.assertEqual(checks, expected)
                self.assertLessEqual(now, 120 + 90)

    def test_final_receipt_is_read_after_a_check_runs_past_the_linger_window(self):
        # Contract: the watcher never stops on a receipt read older than the linger window. Bug caught: refresh
        # already finished, the first read saw cached A, settle (90 s) + a failed check (30 s) reached the 120 s
        # deadline and the loop exited without reading the final generation B the edge serves after 60 s.
        (checks, failures, unknown), checked, now = run_watch(
            [gen('a'), gen('b')], finished_after=1, linger=120, results=[False, True], check_seconds=30)
        self.assertEqual((checks, failures, unknown), (2, 1, False))
        self.assertEqual(checked, [90, 120 + 90])  # b read at 120 (after the window), settled, checked
        self.assertEqual(now, 120 + 90 + 30)

    def test_final_read_after_the_window_that_sees_nothing_new_stops_without_another_poll(self):
        # Bug caught: an extra read/poll after the final read would let a never-ending linger run to the budget.
        (checks, _, unknown), checked, now = run_watch(
            [gen('a')], finished_after=1, linger=120, check_seconds=30)
        self.assertEqual((checks, unknown), (1, False))
        self.assertEqual(checked, [90])
        self.assertEqual(now, 120)  # one read at 120, then stop

    def test_failed_delivery_is_counted_and_later_publications_are_still_checked(self):
        (checks, failures, _), _, _ = run_watch([PRIOR, gen('a'), gen('b')], results=[False, True], finished_after=3)
        self.assertEqual((checks, failures), (2, 1))

    def test_once_stops_after_the_first_check(self):
        (checks, _, _), _, _ = run_watch([gen('a'), gen('b'), gen('c')], once=True)
        self.assertEqual(checks, 1)

    def test_budget_bounds_the_job_when_refresh_state_is_unknown(self):
        (checks, _, unknown), _, now = run_watch([PRIOR], budget=600)
        self.assertEqual((checks, unknown), (0, False))
        self.assertLessEqual(now, 660)

    def test_unknown_read_is_not_a_publication_and_a_seen_generation_is_not_rechecked(self):
        # Includes an edge briefly serving the older generation again.
        (checks, _, unknown), _, _ = run_watch([gen('a'), None, gen('b'), gen('a'), gen('b')], finished_after=5)
        self.assertEqual((checks, unknown), (2, False))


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

        for name, job_name in (('daily-data', 'refresh'), ('forecast-tiles', 'build'),
                               ('live-conditions', 'refresh'), ('live-conditions', 'notify')):
            with self.subTest(workflow=name, job=job_name):
                source = ROOT / '.github' / 'workflows' / f'{name}.yml'
                workflow = yaml.safe_load(source.read_text())
                job = workflow['jobs'][job_name]
                condition = "github.ref == 'refs/heads/main'"
                if name == 'daily-data':  # the hourly check's own request may leave the refresh out
                    condition = ("${{ !cancelled() && " + condition +
                                 " && (needs.due.result == 'skipped' || needs.due.outputs.due == 'true') }}")
                if job_name == 'notify':
                    condition += " && (vars.ENABLE_QUEUES != 'true' || inputs.check_trips)"
                self.assertEqual(job.get('if'), condition)
                self.assertEqual(workflow['permissions'], {})
                self.assertEqual(job['permissions']['contents'], 'read' if job_name == 'notify' else 'write')
                local = [step.get('with', {}) for step in job['steps']
                         if step.get('uses', '').startswith('actions/checkout@')
                         and 'repository' not in step.get('with', {})]
                self.assertEqual(len(local), 1)
                self.assertEqual(local[0].get('ref'),
                                 "${{ github.event_name == 'workflow_dispatch' && 'refs/heads/main' || '' }}")

    def test_workflow_grants_nothing_by_default(self):
        header = self.text.split('\njobs:\n', 1)[0]
        self.assertIn('\npermissions: {}\n', header)
        self.assertEqual(set(self.jobs), {'refresh', 'notify', 'next', 'alarm-clock'})

    def test_publisher_can_push_but_has_no_identity_token_or_actions_write(self):
        refresh = self.jobs['refresh']
        self.assertIn('contents: write', refresh)
        self.assertNotIn('id-token', refresh)
        self.assertNotIn('actions:', refresh)
        self.assertIn('live_loop.py --skip-trips', refresh)
        self.assertNotIn('check_saved_trips', refresh)

    def test_only_notify_gets_the_oidc_identity_and_it_cannot_push(self):
        notify = self.jobs['notify']
        self.assertIn('id-token: write', notify)
        self.assertIn('contents: read', notify)
        self.assertNotIn('contents: write', notify)
        self.assertNotIn('actions: write', notify)
        self.assertNotIn('needs:', notify)  # runs beside the publisher, never gates it
        self.assertIn('scripts/trip_check_loop.py', notify)
        self.assertEqual(sum('id-token: write' in block for block in self.jobs.values()), 1)

    def test_notify_steps_aside_for_the_queue_but_stays_a_manual_trigger(self):
        # With ENABLE_QUEUES=true the Worker's cron queues trip checks
        # (server/trip-queue.ts); the job then runs only when dispatched with check_trips.
        notify = self.jobs['notify']
        self.assertIn("if: github.ref == 'refs/heads/main' && (vars.ENABLE_QUEUES != 'true' || inputs.check_trips)", notify)
        header = self.text.split('\njobs:\n', 1)[0]
        self.assertRegex(header, r'workflow_dispatch:\n    inputs:\n      check_trips:\n(?:        .*\n)*?        type: boolean\n        default: false')

    def test_only_next_and_alarm_clock_can_dispatch_and_hold_no_secrets(self):
        chain = self.jobs['next']
        self.assertIn('actions: write', chain)
        self.assertIn('needs: refresh', chain)
        self.assertIn('gh workflow run live-conditions.yml', chain)
        self.assertNotIn('secrets.', chain)
        self.assertNotIn('actions: write', self.jobs['refresh'] + self.jobs['notify'])
        self.assertEqual({name for name, block in self.jobs.items() if 'actions: write' in block},
                         {'next', 'alarm-clock'})
        self.assertEqual({name for name, block in self.jobs.items() if 'feed-freshness.yml' in block},
                         {'alarm-clock'})

    def test_alarm_clock_is_isolated_and_least_privilege(self):
        alarm = self.jobs['alarm-clock']
        self.assertIn("if: github.ref == 'refs/heads/main'", alarm)
        self.assertNotIn('needs:', alarm)
        self.assertNotIn('secrets.', alarm)
        self.assertNotIn('id-token', alarm)
        self.assertNotIn('contents:', alarm)
        permissions = alarm.split('    permissions:\n', 1)[1].split('    steps:', 1)[0]
        self.assertEqual(permissions.strip(), 'actions: write')
        timeout = re.search(r'timeout-minutes: (\d+)', alarm)
        self.assertIsNotNone(timeout)
        assert timeout is not None
        self.assertLessEqual(int(timeout[1]), 345)
        self.assertEqual(re.findall(r'gh workflow run ([^\s]+)', alarm), ['feed-freshness.yml'])
        self.assertIn('gh workflow run feed-freshness.yml --ref main', alarm)
        self.assertNotIn('needs: alarm-clock', self.text)

    def test_alarm_ticks_hourly_even_when_dispatch_fails(self):
        script = run_block(self.jobs['alarm-clock']).replace('SECONDS', 'test_seconds')
        for status in (0, 1):
            with self.subTest(dispatch_exit=status):
                result, log, _ = run_shell(script, '''
                    test_seconds=0
                    gh() {
                      if [ "$1" = api ]; then echo in_progress; return 0; fi
                      printf '%s|%s\\n' "$test_seconds" "$*" >> "$TEST_LOG"
                      return "$DISPATCH_EXIT"
                    }
                    timeout() {
                      shift
                      "$@"
                      status=$?
                      if [ "$2" = workflow ]; then test_seconds=$((test_seconds + 60)); fi
                      return "$status"
                    }
                    sleep() { test_seconds=$((test_seconds + $1)); }
                ''', DISPATCH_EXIT=str(status))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([int(line.split('|')[0]) for line in log.splitlines()],
                                 [0, 3600, 7200, 10800, 14400, 18000])
                self.assertTrue(all(line.endswith('workflow run feed-freshness.yml --ref main')
                                    for line in log.splitlines()))
                self.assertEqual(result.stdout.count('::warning::'), 6 if status else 0)

    def test_alarm_releases_concurrency_after_refresh_completes(self):
        script = run_block(self.jobs['alarm-clock']).replace('SECONDS', 'test_seconds')
        for completed_at in (1, 3661, 7250):
            with self.subTest(completed_at=completed_at):
                result, log, _ = run_shell(script, '''
                    test_seconds=0
                    gh() {
                      if [ "$1" = api ]; then
                        printf 'poll|%s|%s\\n' "$test_seconds" "$*" >> "$TEST_LOG"
                        if [ "$test_seconds" -ge "$COMPLETED_AT" ]; then
                          echo completed
                        else
                          echo in_progress
                        fi
                      else
                        printf 'dispatch|%s\\n' "$test_seconds" >> "$TEST_LOG"
                      fi
                    }
                    timeout() { shift; "$@"; }
                    sleep() {
                      printf 'sleep|%s\\n' "$1" >> "$TEST_LOG"
                      test_seconds=$((test_seconds + $1))
                    }
                ''', COMPLETED_AT=str(completed_at), GH_REPO='fixture/repo')
                self.assertEqual(result.returncode, 0, result.stderr)
                lines = log.splitlines()
                polls = [line.split('|') for line in lines if line.startswith('poll|')]
                stopped_at = int(polls[-1][1])
                self.assertGreaterEqual(stopped_at, completed_at)
                self.assertLessEqual(stopped_at - completed_at, 240)
                self.assertTrue(all('repos/fixture/repo/actions/runs/1/jobs?per_page=100' in poll[2]
                                    for poll in polls))
                self.assertTrue(all(int(line.split('|')[1]) < completed_at
                                    for line in lines if line.startswith('dispatch|')))
                self.assertTrue(all(int(line.split('|')[1]) <= 240
                                    for line in lines if line.startswith('sleep|')))
                self.assertTrue(lines[-1].startswith('poll|'))

    def test_alarm_status_api_failure_warns_and_keeps_hourly_ticks(self):
        script = run_block(self.jobs['alarm-clock']).replace('SECONDS', 'test_seconds')
        result, log, _ = run_shell(script, '''
            test_seconds=0
            gh() {
              if [ "$1" = api ]; then return 1; fi
              printf '%s\\n' "$test_seconds" >> "$TEST_LOG"
            }
            timeout() { shift; "$@"; }
            sleep() { test_seconds=$((test_seconds + $1)); }
        ''', GH_REPO='fixture/repo')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([int(line) for line in log.splitlines()],
                         [0, 3600, 7200, 10800, 14400, 18000])
        self.assertIn('::warning::Could not read refresh status', result.stdout)

    def test_loop_starts_only_from_schedule_or_dispatch_never_push(self):
        # A push run always waited behind the running loop's concurrency group and was cancelled.
        header = self.text.split('\njobs:\n', 1)[0]
        self.assertIn('\n  schedule:\n', header)
        self.assertIn('\n  workflow_dispatch:\n', header)
        self.assertNotIn('\n  push:\n', header)
        for name, block in self.jobs.items():
            self.assertNotIn("github.event_name == 'push'", block, name)
            self.assertNotIn("github.event_name != 'push'", block, name)
        self.assertIn('live_loop.py --skip-trips --budget-minutes 330', self.jobs['refresh'])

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
        for name in ('daily-data.yml', 'live-conditions.yml', 'forecast-tiles.yml', 'seafloor.yml'):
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
