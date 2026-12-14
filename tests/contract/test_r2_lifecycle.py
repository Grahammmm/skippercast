"""R2 lifecycle rules: run manifests expire, and history backstops never undercut the pipeline's retention."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

from scripts import r2_lifecycle
from tests._support import ROOT


class LifecycleRuleTests(unittest.TestCase):
    def setUp(self):
        self.config = r2_lifecycle.rules(r2_lifecycle.region_ids())
        self.by_prefix = {rule['conditions'].get('prefix', ''): rule for rule in self.config['rules']}

    def days(self, prefix):
        return self.by_prefix[prefix]['deleteObjectsTransition']['condition']['maxAge'] / 86400

    def test_run_manifests_expire_after_seven_days(self):
        self.assertEqual(self.days('runs/'), 7)

    def test_every_region_history_and_verification_archive_has_a_backstop(self):
        regions = r2_lifecycle.region_ids()
        self.assertIn('morro-bay', regions)
        for region in regions:
            self.assertIn(f'data/regions/{region}/history/', self.by_prefix)
            self.assertIn(f'conditions/regions/{region}/verification-archive/', self.by_prefix)
        self.assertIn('data/history/', self.by_prefix)

    def test_backstops_expire_only_after_the_pipeline_stops_referencing_files(self):
        # refresh_regions.py and pipeline/__main__.py keep 90 days of daily history;
        # verification.py keeps 30 days of rows. R2 age counts from upload.
        for script in ('scripts/refresh_regions.py', 'src/skippercast/pipeline/__main__.py'):
            self.assertIn('timedelta(days=90)', (ROOT / script).read_text())
        self.assertIn('retention_days=30', (ROOT / 'src/skippercast/pipeline/verification.py').read_text())
        self.assertGreater(self.days('data/history/'), 90)
        self.assertGreater(self.days('data/regions/morro-bay/history/'), 90)
        self.assertGreater(self.days('conditions/regions/morro-bay/verification-archive/'), 30)

    def test_rules_are_well_formed_unique_and_within_the_r2_limit(self):
        ids = [rule['id'] for rule in self.config['rules']]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertLessEqual(len(ids), 1000)
        for rule in self.config['rules']:
            self.assertTrue(rule['enabled'])
            prefix = rule['conditions'].get('prefix')
            if prefix is not None:
                self.assertTrue(prefix.endswith('/') and not prefix.startswith('/'), prefix)
                self.assertTrue(prefix.split('/')[0] in {'runs', 'data', 'conditions'}, prefix)
        # `lifecycle set` replaces R2's default rule, so it must be restated.
        default = next(rule for rule in self.config['rules'] if rule['id'] == 'Default Multipart Abort Rule')
        self.assertEqual(default['conditions'], {})
        self.assertEqual(default['abortMultipartUploadsTransition']['condition'], {'type': 'Age', 'maxAge': 7 * 86400})

    def test_no_rule_touches_live_pointers_or_tiles(self):
        for rule in self.config['rules']:
            if 'deleteObjectsTransition' not in rule:
                continue
            prefix = rule['conditions'].get('prefix', '')
            self.assertFalse(prefix in ('', 'conditions/', 'data/', 'forecasts/', 'tiles/', 'seafloor/'), prefix)
            self.assertTrue(prefix == 'runs/' or '/history/' in prefix or '/verification-archive/' in prefix, prefix)

    def test_print_changes_nothing(self):
        out = io.StringIO()
        with mock.patch('subprocess.run') as run, contextlib.redirect_stdout(out):
            self.assertEqual(r2_lifecycle.main(['--print']), 0)
        run.assert_not_called()
        self.assertEqual(json.loads(out.getvalue()), self.config)

    def test_without_credentials_it_skips(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith('CLOUDFLARE_')}
        with mock.patch.dict(os.environ, env, clear=True), mock.patch('subprocess.run') as run, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(r2_lifecycle.main([]), 0)
        run.assert_not_called()

    def test_apply_sets_the_whole_configuration_with_wrangler(self):
        seen = {}

        def fake_run(command):
            seen['command'] = command
            seen['config'] = json.loads(Path(command[command.index('--file') + 1]).read_text())
            return mock.Mock(returncode=0)
        env = {'CLOUDFLARE_API_TOKEN': 't', 'CLOUDFLARE_ACCOUNT_ID': 'a'}
        with mock.patch.dict(os.environ, env), mock.patch('subprocess.run', fake_run), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(r2_lifecycle.main(['--bucket', 'feeds']), 0)
        self.assertEqual(seen['command'][0], str(ROOT / 'scripts/deploy-tools/node_modules/.bin/wrangler'))
        self.assertEqual(seen['command'][1:5], ['r2', 'bucket', 'lifecycle', 'set'])
        self.assertIn('feeds', seen['command'])
        self.assertIn('--force', seen['command'])
        self.assertEqual(seen['config'], self.config)

    def test_deploy_applies_the_rules(self):
        deploy = (ROOT / 'scripts' / 'cloudflare_deploy.sh').read_text()
        self.assertIn('scripts/r2_lifecycle.py --bucket "$BUCKET"', deploy)

    def test_feed_bucket_default_is_unchanged(self):
        seen = []
        env = {'CLOUDFLARE_API_TOKEN': 't', 'CLOUDFLARE_ACCOUNT_ID': 'a'}
        with mock.patch.dict(os.environ, env), mock.patch('subprocess.run', lambda c: seen.append(c) or mock.Mock(returncode=0)), \
                contextlib.redirect_stdout(io.StringIO()):
            os.environ.pop('R2_BUCKET', None)
            self.assertEqual(r2_lifecycle.main([]), 0)
            os.environ['R2_BUCKET'] = 'feeds-from-env'
            self.assertEqual(r2_lifecycle.main([]), 0)
        self.assertEqual([c[5] for c in seen], ['skippercast-feeds', 'feeds-from-env'])


class BackupLifecycleTests(unittest.TestCase):
    """The private backup bucket: every deploy writes a full D1 export to d1/; it must expire."""

    def setUp(self):
        self.config = r2_lifecycle.backup_rules()

    def test_d1_exports_expire_after_thirty_days(self):
        rule = next(r for r in self.config['rules'] if r['conditions'].get('prefix') == 'd1/')
        self.assertEqual(rule['id'], 'd1-exports')
        self.assertTrue(rule['enabled'])
        self.assertEqual(rule['deleteObjectsTransition']['condition'], {'type': 'Age', 'maxAge': 30 * 86400})

    def test_only_the_exports_expire(self):
        # secrets/vapid.json (the Web Push pair) lives in the same bucket and must never expire.
        deleting = [r for r in self.config['rules'] if 'deleteObjectsTransition' in r]
        self.assertEqual([r['conditions'] for r in deleting], [{'prefix': 'd1/'}])
        self.assertEqual(len({r['id'] for r in self.config['rules']}), len(self.config['rules']))
        default = next(r for r in self.config['rules'] if r['id'] == 'Default Multipart Abort Rule')
        self.assertEqual(default['conditions'], {})
        self.assertNotIn('deleteObjectsTransition', default)

    def test_the_deploy_writes_exports_under_the_expiring_prefix(self):
        deploy = (ROOT / 'scripts' / 'cloudflare_deploy.sh').read_text()
        self.assertIn('r2 object put "$BACKUP_BUCKET/d1/$stamp-', deploy)
        self.assertIn('BACKUP_BUCKET=${R2_BACKUP_BUCKET:-skippercast-backups}', deploy)
        self.assertEqual(r2_lifecycle.BACKUP_BUCKET, 'skippercast-backups')

    def test_print_shows_the_backup_rules(self):
        out = io.StringIO()
        with mock.patch('subprocess.run') as run, contextlib.redirect_stdout(out):
            self.assertEqual(r2_lifecycle.main(['--backups', '--print']), 0)
        run.assert_not_called()
        self.assertEqual(json.loads(out.getvalue()), self.config)

    def test_apply_targets_the_backup_bucket(self):
        seen = []

        def fake_run(command):
            seen.append((command[5], json.loads(Path(command[command.index('--file') + 1]).read_text())))
            return mock.Mock(returncode=0)
        env = {'CLOUDFLARE_API_TOKEN': 't', 'CLOUDFLARE_ACCOUNT_ID': 'a'}
        with mock.patch.dict(os.environ, env), mock.patch('subprocess.run', fake_run), \
                contextlib.redirect_stdout(io.StringIO()):
            os.environ.pop('R2_BACKUP_BUCKET', None)
            os.environ['R2_BUCKET'] = 'feeds-must-not-be-used'
            self.assertEqual(r2_lifecycle.main(['--backups']), 0)
            os.environ['R2_BACKUP_BUCKET'] = 'backups-from-env'
            self.assertEqual(r2_lifecycle.main(['--backups']), 0)
            self.assertEqual(r2_lifecycle.main(['--backups', '--bucket', 'named']), 0)
        self.assertEqual([bucket for bucket, _ in seen], ['skippercast-backups', 'backups-from-env', 'named'])
        self.assertTrue(all(config == self.config for _, config in seen))

    def run_deploy_slice(self, lifecycle_status):
        # The deploy's backup-bucket block, from creating the bucket to the export stamp, with stub tools.
        source = (ROOT / 'scripts/cloudflare_deploy.sh').read_text()
        start = source.index('if ! out=$("$WRANGLER" r2 bucket create "$BACKUP_BUCKET"',
                             source.index('echo "D1 restore bookmark before migrations'))
        end = source.index('stamp=$(date -u ', start)
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            (folder / 'bin').mkdir()
            stub = folder / 'bin' / 'python3'
            stub.write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> "{folder}/calls"\nexit {lifecycle_status}\n')
            stub.chmod(0o755)
            script = folder / 'slice.sh'
            script.write_text('set -euo pipefail\nWRANGLER=true\nBACKUP_BUCKET=fixture-private\n'
                              + source[start:end] + 'printf "%s\\n" exported\n')
            result = subprocess.run(['bash', str(script)], cwd=tmp, text=True, capture_output=True, timeout=10,
                                    env={'PATH': f'{folder}/bin:{os.defpath}'})
            calls = (folder / 'calls').read_text().splitlines() if (folder / 'calls').exists() else []
        return result, calls

    def test_deploy_applies_the_backup_rules_before_the_export(self):
        result, calls = self.run_deploy_slice(0)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, ['scripts/r2_lifecycle.py --backups --bucket fixture-private'])
        self.assertIn('exported', result.stdout)
        self.assertNotIn('::warning', result.stdout)

    def test_a_failed_rule_update_warns_and_the_deploy_continues(self):
        result, calls = self.run_deploy_slice(1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(calls), 1)
        self.assertIn('::warning title=R2 lifecycle::backup export expiry not applied to fixture-private', result.stdout)
        self.assertIn('exported', result.stdout)


if __name__ == '__main__':
    unittest.main()
