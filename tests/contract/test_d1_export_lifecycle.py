"""Offline tests for owner-managed expiry. Never invoke Wrangler or open a backup."""
import contextlib
from datetime import datetime, timedelta, timezone
import io
import json
import os
import subprocess
import unittest
from unittest.mock import patch

from scripts import d1_export_lifecycle as d1
from tests._support import ROOT


BANNER = "Listing lifecycle rules for bucket 'skippercast-backups'...\n"
EMPTY = BANNER + "There are no lifecycle rules for bucket 'skippercast-backups'.\n"
EXPIRE = "name:     d1-deploy-exports\nenabled:  Yes\nprefix:   d1/\naction:   Expire objects after 90 days"
DEFAULT = ("name:     Default Multipart Abort Rule\nenabled:  Yes\nprefix:   (all prefixes)\n"
           "action:   Abort incomplete multipart uploads after 7 days")
OTHER = "name:     logs\nenabled:  Yes\nprefix:   logs/\naction:   Expire objects after 30 days"
APPLY = ['--apply', 'skippercast-backups']


class ExportLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.call = self.enterContext(patch.object(d1.subprocess, 'run'))
        self.enterContext(patch.object(os, 'environ', {}))

    def invoke(self, args, *output, status=0):
        self.call.reset_mock()
        self.call.side_effect = [s if isinstance(s, Exception) else subprocess.CompletedProcess([], 0, s)
                                 for s in output]
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            self.assertEqual(d1.main(args), status, stderr.getvalue())
        return stdout.getvalue(), stderr.getvalue()

    def commands(self):
        base = [str(ROOT / 'scripts/deploy-tools/node_modules/.bin/wrangler'), 'r2', 'bucket', 'lifecycle']
        for args, kwargs in self.call.call_args_list:
            self.assertEqual(args[0][:4], base)
            self.assertIs(kwargs['check'], True)
            self.assertIn('timeout', kwargs)
            self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
            self.assertEqual(kwargs['stderr'], subprocess.DEVNULL)
            self.assertEqual(kwargs['stdout'], subprocess.PIPE)
            self.assertNotIn('shell', kwargs)
        return [c.args[0][4:] for c in self.call.call_args_list]

    def test_rule_matches_deploy_destination_and_is_offline_by_default(self):
        deploy = (ROOT / 'scripts/cloudflare_deploy.sh').read_text()
        self.assertIn('BACKUP_BUCKET=${R2_BACKUP_BUCKET:-skippercast-backups}', deploy)
        self.assertIn('r2 object put "$BACKUP_BUCKET/d1/$stamp-', deploy)
        self.assertNotIn('d1_export_lifecycle', deploy)
        self.assertIn('scripts/r2_lifecycle.py --bucket "$BUCKET"', deploy)
        out, err = self.invoke([])
        self.call.assert_not_called()
        self.assertFalse(err)
        self.assertEqual(json.loads(out), {
            'id': 'd1-deploy-exports', 'enabled': True, 'conditions': {'prefix': 'd1/'},
            'deleteObjectsTransition': {'condition': {'type': 'Age', 'maxAge': 7776000}},
        })

    def test_only_lists_the_existing_rules(self):
        for rules in [EXPIRE, '\n\n'.join([EXPIRE, OTHER, DEFAULT])]:
            out, err = self.invoke(['--check'], BANNER + rules + '\n')
            self.assertIn('90 days', out)
            self.assertFalse(err)
            self.assertEqual(self.commands(), [['list', 'skippercast-backups']])

    def test_empty_or_unrelated_rules_fail_without_writing(self):
        for body in [EMPTY, BANNER + OTHER]:
            out, err = self.invoke(['--check'], body, status=1)
            self.assertFalse(out)
            self.assertIn('absent', err)
            self.assertEqual(self.commands(), [['list', 'skippercast-backups']])

    def test_concurrent_neighbor_cannot_be_lost_to_a_stale_writer(self):
        # Simulate the old add operation. A second writer can commit OTHER
        # after Wrangler reads the bucket, but before its replacement PUT.
        # Losing OTHER still passes a before + EXPIRE comparison.
        rules = [DEFAULT]
        actions = []

        def interleave(argv, **kwargs):
            action = argv[4]
            actions.append(action)
            snapshot = list(rules)
            if action == 'add':
                rules.append(OTHER)
                rules[:] = snapshot + [EXPIRE]
            return subprocess.CompletedProcess(argv, 0, BANNER + '\n\n'.join(snapshot))

        self.call.side_effect = interleave
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            try:
                status = d1.main(APPLY)
            except SystemExit as refused:
                status = refused.code
        self.assertEqual(actions, [], (actions, rules, status))
        self.assertEqual(status, 2)
        self.assertEqual(rules, [DEFAULT])

        # An actual read can itself be stale. No PUT is allowed in response.
        def racing_list(argv, **kwargs):
            result = interleave(argv, **kwargs)
            if argv[4] == 'list' and OTHER not in rules:
                rules.append(OTHER)
            return result

        self.call.side_effect = racing_list
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(d1.main(['--check']), 1)
        self.assertEqual(actions, ['list'])
        self.assertEqual(rules, [DEFAULT, OTHER])

    def test_refuse_mismatches_overlap_and_ambiguous_output(self):
        cases = ['', BANNER, BANNER.replace('backups', 'feeds') + DEFAULT,
                 BANNER + EXPIRE.replace('Yes', 'No'), BANNER + EXPIRE.replace('90', '30'),
                 BANNER + EXPIRE.replace('d1/', 'different/'), BANNER + EXPIRE + '\n\n' + EXPIRE,
                 BANNER + DEFAULT + '\n\nname:     incomplete', BANNER + DEFAULT + '\nwarning']
        cases += [BANNER + OTHER.replace('logs/', prefix)
                  for prefix in ['(all prefixes)', 'd', 'd1', 'd1/', 'd1/2026', '']]
        for case in cases:
            with self.subTest(case=case):
                self.invoke(['--check'], case, status=1)
                self.assertEqual(self.commands(), [['list', 'skippercast-backups']])

    def test_failed_list_does_not_disclose_output(self):
        failure = subprocess.CalledProcessError(1, ['wrangler'], output='raw diagnostics')
        out, err = self.invoke(['--check'], failure, status=1)
        self.assertNotIn('raw diagnostics', out + err)
        self.assertEqual(self.commands(), [['list', 'skippercast-backups']])

    def test_missing_tool_or_timeout_stops_without_a_retry(self):
        for problem in [FileNotFoundError(), subprocess.TimeoutExpired('wrangler', 60)]:
            out, err = self.invoke(['--check'], problem, status=1)
            self.assertFalse(out)
            self.assertIn('Could not confirm', err)
            self.assertEqual(self.commands(), [['list', 'skippercast-backups']])

    def test_correct_name_alone_is_not_verification(self):
        for rule in [EXPIRE.replace('d1/', '(all prefixes)'), EXPIRE.replace('90', '30'),
                     EXPIRE.replace('after 90 days', 'on 2026-12-24'), EXPIRE.replace('Yes', 'No'),
                     EXPIRE + '\n\n' + OTHER.replace('logs/', 'd1/')]:
            self.invoke(['--check'], BANNER + rule, status=1)
            self.assertEqual(self.commands(), [['list', 'skippercast-backups']])

    def test_wrong_bucket_settings_never_call_wrangler(self):
        for key, value in [('R2_BUCKET', 'skippercast-backups'), ('R2_BACKUP_BUCKET', 'skippercast-feeds'),
                           ('R2_BACKUP_BUCKET', 'another-private-bucket')]:
            with patch.dict(os.environ, {key: value}):
                self.invoke(['--check'], status=1)
                self.call.assert_not_called()

    def test_owner_inventory_requires_complete_pages_and_checks_original_age(self):
        utc = timezone.utc
        now = datetime(2026, 12, 20, 18, 0, tzinfo=utc)

        def row(age, *, reuploaded=False):
            stamp = now - age
            return {'Key': 'd1/' + stamp.strftime('%Y%m%dT%H%M%SZ') + '-' + 'b' * 40 + '.sql',
                    'Size': 456, 'LastModified': (now if reuploaded else stamp).isoformat()}

        def audit(data, *, fails=True):
            buf = io.StringIO(data if isinstance(data, str) else json.dumps(data))
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                if not fails:
                    d1.inventory(buf, now)
                    return out.getvalue()
                with self.assertRaises(d1.Stop) as caught:
                    d1.inventory(buf, now)
            self.assertEqual(out.getvalue(), '')
            self.assertNotIn('private', str(caught.exception))
            self.assertNotIn('.sql', str(caught.exception))
            return str(caught.exception)

        cutoff = timedelta(days=90)
        first = {'Name': d1.BUCKET, 'Prefix': 'd1/', 'MaxKeys': 1, 'KeyCount': 1, 'IsTruncated': True,
                 'NextContinuationToken': 'page-b', 'Contents': [row(cutoff - timedelta(seconds=1))]}
        last = {'Name': d1.BUCKET, 'Prefix': 'd1/', 'MaxKeys': 1, 'KeyCount': 1, 'IsTruncated': False,
                'ContinuationToken': 'page-b', 'Contents': [row(timedelta(minutes=7))]}
        self.assertIn('2 listed deploy exports, none reached 90 days', audit([first, last], fails=False))
        for age in [cutoff, cutoff + timedelta(days=365)]:
            for pos in [0, 1]:
                pages = [first.copy(), last.copy()]
                pages[pos]['Contents'] = [row(age, reuploaded=pos == 1)]
                self.assertIn('1 of 2', audit(pages))
        for invalid in [[], [first], [last], {}, None, '[', [first, last, last], [last, first],
                        [first, dict(first, ContinuationToken='page-b'), last]]:
            audit(invalid)
        for change in [{'Contents': []}, {'Contents': first['Contents']}, {'Name': 'private'},
                       {'Prefix': ''}, {'CommonPrefixes': []}, {'Delimiter': '/'}, {'StartAfter': 'x'},
                       {'KeyCount': 2}, {'KeyCount': True}, {'MaxKeys': 0}, {'IsTruncated': 0},
                       {'ContinuationToken': 'wrong'}, {'NextContinuationToken': ''}, {'NextToken': 'x'}]:
            audit([first, last | change])
        for change in [{'Key': 'private'}, {'Size': 0}, {'LastModified': 'yesterday'},
                       {'LastModified': '2027-01-02T00:00:00Z'}, {'LastModified': '2020-01-02T00:00:00Z'}]:
            audit([first, last | {'Contents': [last['Contents'][0] | change]}])
        audit(json.dumps([first, last]).replace('"Name":', '"Name": "private", "Name":'))
        self.call.assert_not_called()

    def test_offline_inventory_uses_only_stdin_and_reports_no_object_names(self):
        modified = datetime(2026, 12, 19, 18, 0, tzinfo=timezone.utc)
        clock = self.enterContext(patch.object(d1, 'datetime', wraps=datetime))
        clock.now.return_value = modified + timedelta(minutes=1)
        key = 'd1/' + modified.strftime('%Y%m%dT%H%M%SZ') + '-local.sql'
        page = {'Name': d1.BUCKET, 'Prefix': 'd1/', 'MaxKeys': 1000, 'KeyCount': 1, 'IsTruncated': False,
                'Contents': [{'Key': key, 'Size': 5, 'LastModified': modified.strftime('%Y-%m-%dT%H:%M:%SZ')}]}
        with patch.object(d1.sys, 'stdin', io.StringIO(json.dumps([page]))):
            out, err = self.invoke(['--inventory'])
        clock.now.assert_called_once_with(timezone.utc)
        self.assertNotIn(key, out)
        self.assertIn('1 listed', out)
        self.assertFalse(err)
        self.call.assert_not_called()
        with patch.object(d1.sys, 'stdin', io.StringIO('private')):
            out, err = self.invoke(['--inventory'], status=1)
        self.assertFalse(out)
        self.assertNotIn('private', err)
        self.call.assert_not_called()
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            d1.main(['--check', '--inventory'])
        self.call.assert_not_called()

    def test_no_bucket_override_or_implicit_write(self):
        for args in (['--apply'], ['--apply', 'skippercast-feeds'], ['--a', 'skippercast-backups'],
                     ['--check', *APPLY], ['--bucket', 'skippercast-backups']):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                d1.main(args)
            self.call.assert_not_called()
