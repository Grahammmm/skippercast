"""Offline tests for owner-managed expiry. Never invoke Wrangler or open a backup."""
import contextlib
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

    def test_add_once_and_read_back_unchanged_neighbors(self):
        before = BANNER + DEFAULT + '\n\n' + OTHER
        after = BANNER + '\n\n'.join([EXPIRE, OTHER, DEFAULT]) + '\n'
        self.invoke(APPLY, before, 'unreported', after)
        self.assertEqual(self.commands(), [
            ['list', 'skippercast-backups'],
            ['add', 'skippercast-backups', 'd1-deploy-exports', 'd1/', '--expire-days', '90'],
            ['list', 'skippercast-backups'],
        ])
        for args in (APPLY, ['--check']):
            self.invoke(args, after)
            self.assertEqual(self.commands(), [['list', 'skippercast-backups']])

    def test_empty_bucket_requires_owner_apply(self):
        self.invoke(['--check'], EMPTY, status=1)
        self.assertEqual(self.commands(), [['list', 'skippercast-backups']])
        self.invoke(APPLY, EMPTY, '', BANNER + EXPIRE)
        self.assertEqual(len(self.commands()), 3)

    def test_refuse_mismatches_overlap_and_ambiguous_output_before_writing(self):
        cases = ['', BANNER, BANNER.replace('backups', 'feeds') + DEFAULT,
                 BANNER + EXPIRE.replace('Yes', 'No'), BANNER + EXPIRE.replace('90', '30'),
                 BANNER + EXPIRE.replace('d1/', 'different/'), BANNER + EXPIRE + '\n\n' + EXPIRE,
                 BANNER + DEFAULT + '\n\nname:     incomplete', BANNER + DEFAULT + '\nwarning']
        cases += [BANNER + OTHER.replace('logs/', prefix)
                  for prefix in ['(all prefixes)', 'd', 'd1', 'd1/', 'd1/2026', '']]
        for case in cases:
            with self.subTest(case=case):
                self.invoke(APPLY, case, status=1)
                self.assertEqual(self.commands(), [['list', 'skippercast-backups']])

    def test_missing_or_changed_rules_after_add_fail(self):
        for after in [DEFAULT, EXPIRE, DEFAULT.replace('7 days', '2 days') + '\n\n' + EXPIRE]:
            self.invoke(APPLY, BANNER + DEFAULT, '', BANNER + after, status=1)
            self.assertEqual([c[0] for c in self.commands()], ['list', 'add', 'list'])

    def test_failure_at_each_step_stops_without_disclosing_output(self):
        for prefix in ([], [EMPTY], [EMPTY, 'raw diagnostics']):
            failure = subprocess.CalledProcessError(1, ['wrangler'], output='raw diagnostics')
            out, err = self.invoke(APPLY, *prefix, failure, status=1)
            self.assertNotIn('raw diagnostics', out + err)
            self.assertEqual(len(self.commands()), len(prefix) + 1)

    def test_missing_tool_or_timeout_stops_and_requires_readback(self):
        for problem in [FileNotFoundError(), subprocess.TimeoutExpired('wrangler', 60)]:
            out, err = self.invoke(APPLY, EMPTY, problem, status=1)
            self.assertFalse(out)
            self.assertIn('Check the bucket before retrying', err)
            self.assertEqual([c[0] for c in self.commands()], ['list', 'add'])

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
                self.invoke(APPLY, status=1)
                self.call.assert_not_called()

    def test_no_bucket_override_or_implicit_write(self):
        for args in (['--apply'], ['--apply', 'skippercast-feeds'], ['--a', 'skippercast-backups'],
                     ['--check', *APPLY], ['--bucket', 'skippercast-backups']):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                d1.main(args)
            self.call.assert_not_called()
