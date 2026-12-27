"""Execute the deploy workflow's pre-checkout source selection and its report job offline."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest
from unittest.mock import patch
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit
from tests._support import ROOT
from tests.integration.test_deploy_source import guard

WORKFLOW = (ROOT / '.github/workflows/deploy-cloudflare.yml').read_text()
SOURCE, DEPLOY = WORKFLOW.split('\n  deploy:', 1)
RULES_JOB = DEPLOY.split('\n  import_rules:', 1)[1].split('\n  stage_relief:', 1)[0]
SCRIPT = textwrap.dedent(SOURCE.split("          python3 - <<'PY'\n", 1)[1].split('\n          PY', 1)[0])
DEPLOY_JOB, AFTER = DEPLOY.split('\n  report:', 1)
REPORT, ROLLBACK = AFTER.split('\n  rollback:', 1)
REPORT_SCRIPT = textwrap.dedent(REPORT.split("          python3 - <<'PY'\n", 1)[1].split('\n          PY', 1)[0])
REPO = 'Grahammmm/skippercast'
# Main's first-parent chain, newest first: E (head) <- D <- C <- B <- A. D merges topic commit T.
A, B, C, D, E, T = ('a' * 40, 'b' * 40, 'c' * 40, 'd' * 40, 'e' * 40, 'f' * 40)


def commit(sha, *parents):
    return {'sha': sha, 'parents': [{'sha': p} for p in parents]}


HISTORY = [commit(E, D), commit(D, C, T), commit(T, C), commit(C, B), commit(B, A), commit(A)]


class DeployToolTests(unittest.TestCase):
    def test_wrangler_is_locked_and_installed_before_provider_credentials(self):
        tools = ROOT / 'scripts/deploy-tools'
        dependencies = json.loads((tools / 'package.json').read_text())['dependencies']
        packages = json.loads((tools / 'package-lock.json').read_text())['packages']
        self.assertEqual(dependencies, packages.pop('')['dependencies'])
        self.assertEqual(dependencies, {'wrangler': packages['node_modules/wrangler']['version']})
        for name, package in packages.items():
            with self.subTest(package=name):
                self.assertTrue(package['resolved'].startswith('https://registry.npmjs.org/'))
                self.assertRegex(package['integrity'], r'^sha512-[A-Za-z0-9+/]{86}==$')
        install = 'scripts/deploy-tools/install.sh'
        for job in (DEPLOY_JOB.split('\n  import_rules:')[0], RULES_JOB, ROLLBACK):
            self.assertEqual(job.count(install), 1)
            self.assertLess(job.index(install), job.index('secrets.CLOUDFLARE_'))
        for job in (DEPLOY_JOB.split('\n  import_rules:')[0], RULES_JOB):
            self.assertIn('ref: ${{ github.workflow_sha }}', job[:job.index(install)])
            self.assertIn('scripts/deploy-tools/', job[:job.index(install)])
        for script in ('cloudflare_deploy.sh', 'cloudflare_rollout.sh', 'r2_lifecycle.py',
                       'advisor/import-rules.mjs'):
            self.assertNotIn('npx', (ROOT / 'scripts' / script).read_text())
        self.assertNotIn('npx', WORKFLOW)

    def test_installer_hands_older_checkouts_the_locked_cli_offline(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tools = root / 'controller tools'
            candidate = root / 'checked commit'
            candidate.mkdir()
            (tools / 'node_modules/.bin').mkdir(parents=True)
            (tools / 'node_modules/wrangler').mkdir()
            cli = tools / 'node_modules/.bin/wrangler'
            cli.write_text('#!/bin/sh\nexit 0\n')
            cli.chmod(0o700)
            script = tools / 'install.sh'
            script.write_text((ROOT / 'scripts/deploy-tools/install.sh').read_text())
            npm = root / 'npm'
            npm.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > args\nexit "$NPM_STATUS"\n')
            npm.chmod(0o700)
            env = {'PATH': f'{root}:/usr/bin:/bin', 'GITHUB_WORKSPACE': str(candidate),
                   'GITHUB_ENV': str(root / 'env'), 'RUNNER_TEMP': str(root), 'NPM_STATUS': '1'}
            self.assertNotEqual(subprocess.run(['bash', script], env=env, cwd=root).returncode, 0)
            self.assertFalse((root / 'env').exists())
            env['NPM_STATUS'] = '0'
            subprocess.run(['bash', script], env=env, cwd=root, check=True)
            self.assertEqual((root / 'args').read_text().splitlines(),
                             ['ci', '--prefix', str(tools), '--ignore-scripts', '--no-audit', '--no-fund'])
            output = dict(line.split('=', 1) for line in (root / 'env').read_text().splitlines())
            self.assertEqual(output['WRANGLER'], str(cli))
            self.assertEqual(output['npm_config_offline'], 'true')
            self.assertEqual(list(Path(output['npm_config_cache']).iterdir()), [])
            self.assertEqual(Path(output['TMPDIR']).parent, tools)
            self.assertEqual((candidate / 'node_modules/.bin/wrangler').resolve(), cli)
            self.assertEqual((candidate / 'node_modules/wrangler').resolve(), tools / 'node_modules/wrangler')


class RulesImportJobTests(unittest.TestCase):
    def test_apply_follows_a_successful_unheld_deploy_and_a_verified_dry_run(self):
        gate, steps = RULES_JOB.split('    steps:', 1)
        for required in ("needs: [source, deploy]", "github.ref == 'refs/heads/main'", 'github.ref_protected',
                         "needs.deploy.result == 'success'", "needs.deploy.outputs.held == 'false'",
                         "needs.deploy.outputs.deployed == 'true'"):
            self.assertIn(required, gate)
        self.assertIn('ref: ${{ needs.source.outputs.sha }}', steps)
        dry, apply = steps.split('      - name: Apply the review-only dated rules batch', 1)
        self.assertNotIn('secrets.CLOUDFLARE_API_TOKEN', dry)
        self.assertIn("if: steps.rules.outputs.changed == 'true'", apply)
        self.assertIn('--expect-database=skippercast --apply', apply)

    def test_dry_run_rejects_wrong_target_empty_batch_and_extra_output(self):
        dry = RULES_JOB.split('      - name: Dry-run and verify the private-preview database', 1)[1]
        body = dry.split('        run: |\n', 1)[1].split('      - name: Apply', 1)[0]
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp) / 'dry-run.bash'
            script.write_text('node() { printf "%s\\n" "$SYNTHETIC_PLAN"; }\n' + textwrap.dedent(body))
            for receipt, accepted in [('database=skippercast rows=3', True), ('database=other rows=3', False),
                                      ('database=skippercast rows=0', False),
                                      ('database=skippercast rows=3\nextra diagnostic', False)]:
                with self.subTest(receipt=receipt):
                    result = subprocess.run(['bash', '-eo', 'pipefail', script], text=True, capture_output=True,
                                            env={'GITHUB_RUN_ATTEMPT': '1', 'SYNTHETIC_PLAN': receipt}, check=False)
                    self.assertEqual(result.returncode == 0, accepted)
                    if accepted:
                        self.assertEqual(result.stdout, 'Dry-run rules batch rows: 3\n')
                    else:
                        self.assertNotIn(receipt, result.stdout + result.stderr)


def run(sha, run_id, status='completed', conclusion: str | None = 'success', **extra):
    return {'id': run_id, 'name': 'Offline checks', 'path': '.github/workflows/ci.yml', 'event': 'push',
            'head_branch': 'main', 'head_sha': sha, 'head_repository': {'full_name': REPO},
            'status': status, 'conclusion': conclusion, **extra}


class SourceSelectionTests(unittest.TestCase):
    def run_gate(self, runs, head=E, history=None, trigger=None, event='workflow_run', ref='refs/heads/main',
                 main=None, error=None):
        """runs maps a commit to its push/main Offline checks runs (or a raw listing); a missing commit has none."""
        calls = []
        def respond(request, timeout):
            calls.append((request, timeout))
            if error:
                raise error
            url = urlsplit(request.full_url)
            if url.path.endswith('/git/ref/heads/main'):
                doc = main if main is not None else {'ref': 'refs/heads/main', 'object': {'type': 'commit', 'sha': head}}
            elif url.path.endswith('/commits'):
                self.assertEqual(parse_qs(url.query)['sha'], [head])
                doc = HISTORY if history is None else history
            elif url.path.endswith('/actions/workflows/ci.yml/runs'):
                query = parse_qs(url.query)
                self.assertEqual((query['event'], query['branch']), (['push'], ['main']))
                found = runs.get(query['head_sha'][0], [])
                doc = found if isinstance(found, dict) else {'total_count': len(found), 'workflow_runs': found}
            else:
                raise AssertionError('unexpected metadata read ' + request.full_url)
            return io.BytesIO(json.dumps(doc).encode())
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / 'output'
            env = {'GITHUB_EVENT_NAME': event, 'GITHUB_REF': ref, 'GITHUB_REPOSITORY': REPO,
                   'GITHUB_SHA': head, 'TRIGGER_SHA': head if trigger is None else trigger, 'GITHUB_OUTPUT': str(output)}
            stdout, stderr = io.StringIO(), io.StringIO()
            code = 0
            with patch.dict(os.environ, env), patch('urllib.request.OpenerDirector.open', side_effect=respond), \
                    contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                try:
                    exec(compile(SCRIPT, 'workflow-source-gate', 'exec'), {'__name__': '__main__'})
                except SystemExit as stop:
                    code = stop.code
            text = output.read_text() if output.exists() else ''
            outputs = dict(line.split('=', 1) for line in text.splitlines())
            return code, outputs, stdout.getvalue(), stderr.getvalue(), calls

    def test_green_head_is_selected_without_credentials(self):
        for event in ('workflow_run', 'workflow_dispatch'):
            with self.subTest(event=event):
                code, out, stdout, stderr, calls = self.run_gate({E: [run(E, 9)]}, event=event)
                self.assertEqual(code, 0, stderr)
                self.assertEqual((out['eligible'], out['sha']), ('true', E))
                self.assertEqual(calls[0][0].full_url, 'https://api.github.com/repos/' + REPO + '/git/ref/heads/main')
                self.assertTrue(all(request.get_header('Authorization') is None and timeout == 15 for request, timeout in calls))
                self.assertIn('Selected for deployment: ' + E, stdout)

    def test_newer_unchecked_main_deploys_the_newest_checked_ancestor(self):
        # CI for C passed after D and E merged. D may still be queued, or E may
        # have superseded it. Neither state may count as passing CI for D.
        for status, conclusion, reason in [('queued', None, 'pending'), ('completed', 'cancelled', 'cancelled')]:
            with self.subTest(status=status, conclusion=conclusion):
                code, out, _, stderr, _ = self.run_gate({E: [run(E, 12, 'in_progress', None)],
                                                        D: [run(D, 11, status, conclusion)],
                                                        C: [run(C, 10)], B: [run(B, 9)]}, trigger=C)
                self.assertEqual(code, 0, stderr)
                self.assertEqual((out['eligible'], out['sha']), ('true', C))
                self.assertIn('eeeeeeeee pending', out['reason'])
                self.assertIn('ddddddddd ' + reason, out['reason'])

    def test_failed_newer_commit_is_never_selected_and_an_older_green_one_is(self):
        code, out, _, stderr, _ = self.run_gate({E: [run(E, 12, conclusion='failure')], D: [run(D, 11, conclusion='cancelled')],
                                                 C: [run(C, 10)]})
        self.assertEqual(code, 0, stderr)
        self.assertEqual(out['sha'], C)
        self.assertIn('eeeeeeeee failure', out['reason'])

    def test_a_newer_failed_or_pending_rerun_hides_an_older_success(self):
        for status, conclusion in [('completed', 'failure'), ('in_progress', None), ('queued', None)]:
            with self.subTest(status=status):
                runs = {E: [run(E, 20, status, conclusion), run(E, 12)], D: [run(D, 11)]}
                code, out, _, stderr, _ = self.run_gate(runs)
                self.assertEqual(code, 0, stderr)
                self.assertEqual(out['sha'], D)
        # A newer success after an older failure counts.
        self.assertEqual(self.run_gate({E: [run(E, 12, conclusion='failure'), run(E, 20)]})[1]['sha'], E)

    def test_wrong_provenance_runs_are_not_success(self):
        for key, value in [('path', '.github/workflows/other.yml'), ('name', 'Other'), ('event', 'pull_request'),
                           ('head_branch', 'topic'), ('head_sha', T), ('head_repository', {'full_name': 'x/y'}),
                           ('head_repository', None)]:
            with self.subTest(key=key):
                bad = run(E, 12)
                bad[key] = value
                code, out, _, stderr, _ = self.run_gate({E: [bad], D: [run(D, 11)]})
                self.assertEqual(code, 0, stderr)
                self.assertEqual(out['sha'], D)

    def test_out_of_order_completion_still_deploys_the_newest_green_commit(self):
        # D finished first; then C's late completion triggers a run. D, not C, is selected.
        code, out, _, stderr, _ = self.run_gate({E: [run(E, 12, 'in_progress', None)], D: [run(D, 11)], C: [run(C, 10)]}, trigger=C)
        self.assertEqual(code, 0, stderr)
        self.assertEqual(out['sha'], D)

    def test_only_first_parents_are_searched(self):
        # T (merged by D) has a green run but is not a main head; it is never consulted.
        code, out, _, stderr, calls = self.run_gate({T: [run(T, 99)], B: [run(B, 9)]})
        self.assertEqual(code, 0, stderr)
        self.assertEqual(out['sha'], B)
        self.assertFalse(any('head_sha=' + T in request.full_url for request, _ in calls))

    def test_nothing_green_holds_with_a_warning_and_no_sha(self):
        code, out, stdout, stderr, _ = self.run_gate({E: [run(E, 12, 'in_progress', None)]})
        self.assertEqual(code, 0, stderr)
        self.assertEqual((out['eligible'], out['sha']), ('false', ''))
        self.assertIn('no commit among the newest 5', out['reason'])
        self.assertIn('::warning title=Deploy held::', stdout)

    def test_search_depth_is_bounded(self):
        chain = ['%040x' % n for n in range(1, 40)][::-1]
        history = [commit(sha, parent) for sha, parent in zip(chain, chain[1:])] + [commit(chain[-1])]
        code, out, _, stderr, calls = self.run_gate({chain[-1]: [run(chain[-1], 1)]}, head=chain[0], history=history)
        self.assertEqual(code, 0, stderr)
        self.assertEqual(out['eligible'], 'false')
        self.assertEqual(sum('/actions/workflows/ci.yml/runs' in request.full_url for request, _ in calls), 20)

    def test_non_main_or_bad_identity_fails_before_reads(self):
        for ref, trigger, event in [('refs/heads/topic', E, 'workflow_dispatch'), ('refs/tags/main', E, 'workflow_run'),
                                    ('refs/heads/main', '', 'workflow_run'), ('refs/heads/main', 'invalid', 'workflow_run'),
                                    ('refs/heads/main', E, 'pull_request')]:
            with self.subTest(ref=ref, trigger=trigger, event=event):
                code, out, _, stderr, calls = self.run_gate({E: [run(E, 9)]}, ref=ref, trigger=trigger, event=event)
                self.assertEqual(code, 1)
                self.assertEqual(out, {})
                self.assertIn('::error::', stderr)
                self.assertEqual(calls, [])

    def test_bad_main_history_or_ci_metadata_fails_closed(self):
        for doc in ([], {}, {'ref': 'refs/heads/main'}, {'ref': 'refs/heads/topic', 'object': {'type': 'commit', 'sha': E}},
                    {'ref': 'refs/heads/main', 'object': {'type': 'tag', 'sha': E}},
                    {'ref': 'refs/heads/main', 'object': {'type': 'commit', 'sha': None}},
                    {'ref': 'refs/heads/main', 'object': {'type': 'commit', 'sha': 'bad'}}):
            with self.subTest(main=doc):
                code, out, _, _, _ = self.run_gate({E: [run(E, 9)]}, main=doc)
                self.assertEqual((code, out), (1, {}))
        for history in ({}, [None], [{'sha': E}], [commit(D, C)], [{'sha': 'bad', 'parents': []}]):
            with self.subTest(history=history):
                code, out, _, _, _ = self.run_gate({E: [run(E, 9)]}, history=history)
                self.assertEqual((code, out), (1, {}))
        for listing in ({}, {'total_count': 2, 'workflow_runs': [run(E, 9)]}, {'total_count': 101, 'workflow_runs': [run(E, 9)]},
                        {'total_count': True, 'workflow_runs': [run(E, 9)]}, {'total_count': 1, 'workflow_runs': [None]},
                        {'total_count': 1, 'workflow_runs': [run(E, '9')]}, {'total_count': 1, 'workflow_runs': [run(E, 0)]}):
            with self.subTest(listing=listing):
                code, out, _, _, _ = self.run_gate({E: listing})
                self.assertEqual((code, out), (1, {}))

    def test_network_failures_fail_closed(self):
        for error in (URLError('unavailable'), TimeoutError('timeout')):
            with self.subTest(error=error):
                code, out, _, stderr, _ = self.run_gate({}, error=error)
                self.assertEqual((code, out), (1, {}))
                self.assertIn('eligibility unavailable', stderr)

    def test_main_moving_past_the_selection_still_passes_the_ancestry_recheck(self):
        code, out, _, stderr, _ = self.run_gate({E: [run(E, 9)]})
        self.assertEqual(out['sha'], E, stderr)
        newer = '1' * 40
        def metadata(path):
            if '/git/ref/' in path:
                return {'ref': 'refs/heads/main', 'object': {'type': 'commit', 'sha': newer}}
            if '/compare/' in path:
                self.assertIn('/compare/' + E + '...' + newer, path)
                return {'status': 'ahead', 'ahead_by': 1, 'behind_by': 0}
            return {'total_count': 1, 'workflow_runs': [run(E, 9)]}
        self.assertEqual(guard.verify_source(REPO, 'refs/heads/main', E, metadata), 9)

    def test_serialized_workflow_wiring_and_rollback_boundary(self):
        header, gate = SOURCE.split('\n  source:', 1)
        concurrency = header.split('\nconcurrency:\n', 1)[1].split('\njobs:', 1)[0]
        source_if = ' '.join(gate.split('    if: >-\n', 1)[1].split('    runs-on:', 1)[0].split())
        ci_admission = source_if.split("(github.event_name == 'workflow_run' && ", 1)[1][:-1]
        self.assertEqual(
            ' '.join(line.strip() for line in concurrency.splitlines()
                     if line.strip() and not line.lstrip().startswith('#')),
            "group: >- ${{ (github.event_name != 'workflow_run' || (" + ci_admission + ")) "
            "&& 'deploy-cloudflare' || format('deploy-skipped-{0}', github.run_id) }} "
            "cancel-in-progress: false",
            'non-admitted CI completions must not evict a pending deploy; dispatch stays serialized',
        )
        self.assertNotIn('secrets.', gate)
        self.assertNotIn('actions/checkout', gate)
        self.assertIn('TRIGGER_SHA: ${{ github.event.workflow_run.head_sha || github.sha }}', gate)
        for condition in ("github.event.workflow_run.conclusion == 'success'", "github.event.workflow_run.event == 'push'",
                          "github.event.workflow_run.head_branch == 'main'"):
            self.assertIn(condition, gate)
            self.assertIn(condition, DEPLOY_JOB)
        deploy = DEPLOY_JOB
        self.assertIn('needs: source', deploy)
        self.assertIn("needs.source.result == 'success' && needs.source.outputs.eligible == 'true'", deploy)
        # The selected commit is what is checked out, rechecked and named in the Worker version.
        self.assertIn('ref: ${{ needs.source.outputs.sha }}', deploy)
        self.assertIn('DEPLOY_SHA: ${{ needs.source.outputs.sha }}', deploy)
        # GITHUB_SHA (the newer main head) appears only to relabel a pre-change deploy script.
        uses = [line.strip() for line in deploy.splitlines() if 'GITHUB_SHA' in line and not line.strip().startswith('#')]
        self.assertEqual(uses, ['GITHUB_SHA="$DEPLOY_SHA" bash scripts/cloudflare_deploy.sh'])
        script = (ROOT / 'scripts/cloudflare_deploy.sh').read_text()
        self.assertIn('--message "${DEPLOY_SHA:-${GITHUB_SHA:-local}} run ${GITHUB_RUN_ID:-local}"', script)
        guard_run = 'run: python3 "$CONTROLLER/scripts/check_deploy_source.py"'
        check = deploy.index(guard_run)
        check_step = deploy[deploy.rfind('      - name:', 0, check):check]
        self.assertNotIn('if:', check_step, 'all eligible deployments recheck exact CI')
        self.assertLess(check, deploy.index('- uses: actions/setup-node'))
        production = deploy.index('Read the commit production serves')
        final = deploy.index('Recheck source immediately before production writes')
        write = deploy.index('id: deploy')
        self.assertGreater(production, deploy.index('Require a smoke-test address before deploying'))
        self.assertLess(production, final)
        self.assertLess(final, write)
        self.assertEqual(deploy.count(guard_run), 2)
        self.assertIn(guard_run + ' --production', deploy[final:write])
        for line in ('PRODUCTION_STATE: ${{ steps.production.outputs.state }}', 'PRODUCTION_SHA: ${{ steps.production.outputs.sha }}',
                     'PRODUCTION_REASON: ${{ steps.production.outputs.reason }}'):
            self.assertIn(line, deploy[final:write])
        self.assertIn("if: steps.recheck.outputs.hold == 'false'", deploy[write:write + 200])
        # Reading production only lists; every Wrangler write happens in the deploy step or a rollback.
        read_step = deploy[production:final]
        commands = sorted(line.split('"$WRANGLER" ', 1)[1].split()[0:2] for line in read_step.splitlines() if '"$WRANGLER" ' in line)
        self.assertEqual(commands, [['deployments', 'list'], ['versions', 'list']])
        self.assertIn('node "$CONTROLLER/scripts/worker_versions.mjs" live-commit', read_step)
        self.assertNotIn('exit 1', read_step, 'an unreadable production is a hold, decided by the recheck')
        self.assertIn("if: steps.deploy.outputs.deployed == 'true' || steps.deploy.outputs.version != ''", deploy)
        self.assertIn('deployed: ${{ steps.smoke.outputs.deployed }}', deploy, 'upload alone must not report a deploy')
        self.assertIn('PRODUCTION_VERSION: ${{ steps.production.outputs.version }}', deploy)
        self.assertIn("if: (failure() || cancelled()) && (steps.deploy.outputs.deployed == 'true' || steps.smoke.outputs.rollout_started == 'true')", deploy)
        self.assertNotIn('needs: source', ROLLBACK)
        self.assertNotIn('check_deploy_source', ROLLBACK)
        self.assertIn("inputs.action == 'rollback'", ROLLBACK)


class BackupOutputTests(unittest.TestCase):
    def test_backup_commands_do_not_log_vendor_output_and_fail_closed(self):
        # The vendor may print a signed download URL even when export succeeds.
        # Run the production backup block, substituting a local Wrangler fixture.
        source = (ROOT / 'scripts/cloudflare_deploy.sh').read_text()
        start = source.index('stamp=$(date -u ')
        end = source.index('"$WRANGLER" d1 migrations apply', start)
        stub = textwrap.dedent('''\
            set -euo pipefail
            WRANGLER=fake_wrangler
            DB_NAME=fixture
            CONFIG=fixture.json
            BACKUP_BUCKET=fixture-private
            DEPLOY_SHA=fixture
            backup=var/d1.sql
            fake_wrangler() {
              printf '%s\\n' 'https://example.invalid/export?signature=DUMMY_ONLY' >&1
              printf '%s\\n' 'https://example.invalid/export?signature=DUMMY_ONLY' >&2
              case "$*" in
                'd1 export '*)
                  [ "$FAIL_AT" != export ] || return 17
                  printf '%s\\n' 'fixture-only SQL' > "$6"
                  ;;
                'r2 object put '*)
                  [ "$FAIL_AT" != upload ] || return 18
                  cp "$6" uploaded.sql
                  ;;
                *) return 99 ;;
              esac
            }
        ''')
        for fail_at, status in (('', 0), ('export', 1), ('upload', 1)):
            with self.subTest(fail_at=fail_at), tempfile.TemporaryDirectory() as tmp:
                folder = Path(tmp)
                (folder / 'var').mkdir()
                script = folder / 'backup-fixture.sh'
                script.write_text(stub + source[start:end] + '\nprintf "%s\\n" migrated\n')
                result = subprocess.run(['bash', str(script)], cwd=tmp, text=True,
                                        capture_output=True, timeout=10,
                                        env={'PATH': os.defpath, 'FAIL_AT': fail_at})
                self.assertNotIn('DUMMY_ONLY', result.stdout, 'vendor stdout leaked')
                self.assertNotIn('DUMMY_ONLY', result.stderr, 'vendor stderr leaked')
                self.assertEqual(result.returncode, status)
                self.assertFalse(list((folder / 'var').iterdir()), 'local backup must be cleaned up')
                if fail_at:
                    self.assertNotIn('migrated', result.stdout)
                    self.assertFalse((folder / 'uploaded.sql').exists())
                    self.assertIn(f'D1 backup {fail_at} failed', result.stderr)
                else:
                    self.assertIn('migrated', result.stdout)
                    self.assertEqual((folder / 'uploaded.sql').read_text(), 'fixture-only SQL\n')


class GradualRolloutTests(unittest.TestCase):
    def test_split_smoke_promotion_and_explicit_rollback(self):
        # Run the real rollout and rollback shell bodies against a fake deployment
        # listing. A failed pinned smoke must never reach promotion.
        rollback = DEPLOY_JOB.split('      - name: Roll back after a failed smoke test\n', 1)[1]
        rollback = textwrap.dedent(rollback.split('        run: |\n', 1)[1].split('\n  import_rules:', 1)[0])
        for scenario in ('compatible', 'different_build', 'bad_canary', 'bad_promoted', 'late_version', 'missing_version',
                         'late_deploy', 'list_lag', 'deploy_missing'):
            with self.subTest(scenario=scenario), tempfile.TemporaryDirectory() as tmp:
                folder = Path(tmp)
                (folder / 'scripts').mkdir()
                (folder / 'scripts/worker_versions.mjs').write_bytes((ROOT / 'scripts/worker_versions.mjs').read_bytes())
                (folder / 'scripts/wrangler_config.mjs').write_text('')  # inert config generation
                (folder / 'scripts/smoke_test.sh').write_text(textwrap.dedent('''\
                    printf 'smoke %s %s\\n' "${SMOKE_VERSION:-unpinned}" "$SMOKE_COMMIT" >> calls
                    if [ -n "${SMOKE_VERSION:-}" ]; then [ "$SCENARIO" != bad_canary ];
                    else [ "$SCENARIO" != bad_promoted ]; fi
                '''))
                for name, body in {
                    'curl': '''\
                        [ "$SCENARIO" != different_build ] || BUILD=9876543210
                        printf '{"service":"SkipperCast","revision":"%s","build":"%s"}\\n' "$PRODUCTION_SHA" "$BUILD"
                    ''',
                    'sleep': 'printf "wait %s\\n" "$1" >> calls\n',
                    'wrangler': '''\
                        printf '%s\\n' "$*" >> calls
                        case "$1 $2" in
                          'deployments list')
                            # list_lag: the first two reads after the smoke write still show the old allocation.
                            if [ -s lag ]; then n=$(cat lag); echo $((n - 1)) > lag; [ "$n" -le 0 ] || exec cat before.json; fi
                            exec cat traffic.json;;
                          'versions view')
                            # Cloudflare may not list a just-uploaded version yet (code 100146).
                            echo . >> views
                            [ "$3" = "$VERSION" ] && [ "$(wc -l < views)" -gt "$VIEW_FAILS" ]; exit;;
                          'versions deploy')
                            # ...and can still miss it on deploy after the view read it back.
                            echo . >> deploys
                            if [ "$(wc -l < deploys)" -le "$DEPLOY_FAILS" ]; then
                              echo 'The requested Worker version could not be found [code: 100146]' >&2; exit 1
                            fi
                            [ "$SCENARIO" != list_lag ] || [ -e lag ] || { cp traffic.json before.json; echo 2 > lag; }
                            set -- "$3" "$4";;
                          'triggers deploy') exit 0;;
                          'rollback '*) [ "$SCENARIO" != rollback_refused ] || exit 1; set -- "$2@100";;
                          *) exit 99;;
                        esac
                        jq -n --args '[{created_on:"2026-11-01T00:00:00Z", versions:
                          [$ARGS.positional[] | select(contains("@")) | split("@") |
                           {version_id:.[0], percentage:(.[1]|tonumber)}]}]' -- "$@" > traffic.json
                    ''',
                }.items():
                    tool = folder / name
                    tool.write_text('#!/bin/bash\nset -eu\n' + textwrap.dedent(body))
                    tool.chmod(0o755)
                output = folder / 'output'
                env = {'PATH': f'{folder}:{os.environ["PATH"]}', 'WRANGLER': str(folder / 'wrangler'),
                       'SITE': 'https://example.invalid', 'SMOKE': 'failure', 'FAILED_BUILD': 'abcdef0123',
                       'BUILD': 'abcdef0123', 'PRODUCTION_SHA': B, 'DEPLOY_SHA': D, 'GITHUB_RUN_ID': '123',
                       'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_OUTPUT': str(output), 'GITHUB_STEP_SUMMARY': 'summary',
                       'SCENARIO': scenario, 'PREVIOUS': '1' * 36, 'VERSION': '2' * 36,
                       'VIEW_FAILS': {'late_version': '2', 'missing_version': '99'}.get(scenario, '0'),
                       'DEPLOY_FAILS': {'late_deploy': '2', 'deploy_missing': '99'}.get(scenario, '0')}
                old, new = env['PREVIOUS'], env['VERSION']
                (folder / 'traffic.json').write_text(json.dumps([{'created_on': '2026-11-01T00:00:00Z',
                    'versions': [{'version_id': old, 'percentage': 100}]}]))
                result = subprocess.run(['bash', str(ROOT / 'scripts/cloudflare_rollout.sh')], cwd=folder,
                                        env=env, text=True, capture_output=True, timeout=15)
                calls = (folder / 'calls').read_text()
                if scenario == 'missing_version':
                    # Never routes traffic to a version Cloudflare cannot read back, and leaves
                    # nothing for the rollback step (rollout_started stays unset).
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f'{new} is still not readable after 12 tries', result.stderr)
                    self.assertEqual(calls.count(f'versions view {new}'), 12)
                    self.assertEqual(calls.count('wait 10'), 11)
                    self.assertNotIn('versions deploy', calls)
                    self.assertFalse(output.exists())
                    continue
                if scenario == 'deploy_missing':
                    # 100146 on every smoke write: 12 tries while traffic stays old, then fail before any smoke.
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('Could not route the smoke allocation', result.stderr)
                    self.assertEqual(calls.count(f'versions deploy {old}@90 {new}@10'), 12)
                    self.assertEqual(calls.count('wait 10'), 11)
                    self.assertNotIn('wait 30', calls)
                    self.assertNotIn('\nsmoke ', '\n' + calls)
                    self.assertEqual(output.read_text(), 'rollout_started=true\n')
                    continue
                self.assertLess(calls.rindex(f'versions view {new}'), calls.index('versions deploy'))
                self.assertEqual(calls.count('wait 10'),
                                 2 if scenario in ('late_version', 'late_deploy', 'list_lag') else 0)
                baseline, share = (100, 0) if scenario == 'different_build' else (90, 10)
                self.assertIn(f'versions deploy {old}@{baseline} {new}@{share}', calls)
                self.assertIn(f'wait 30\nsmoke {new} {D}', calls)
                if scenario.startswith('bad_'):
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(output.read_text(), 'rollout_started=true\n')
                    if scenario == 'bad_canary':
                        self.assertNotIn(f'versions deploy {new}@100', calls)
                    script = folder / 'rollback.sh'
                    script.write_text(rollback)
                    # Only a rollback Cloudflare lists as live is reported as one; the job stays red either way.
                    for answer, message, result in (
                            ('rollback_refused', '::error::Deployment of ', 'unconfirmed'),
                            (scenario, '::error title=Rolled back::Deployment of ', 'confirmed')):
                        output.write_text('')
                        restored = subprocess.run(['bash', '-eo', 'pipefail', str(script)], cwd=folder,
                                                  env={**env, 'SITE': '', 'SCENARIO': answer},
                                                  text=True, capture_output=True, timeout=15)
                        self.assertEqual(restored.returncode, 1, restored.stderr)
                        self.assertIn(message + D, restored.stdout)
                        self.assertEqual(output.read_text().splitlines()[-1], 'result=' + result)
                    self.assertIn(f'rolled back to Worker version {old}, now live', restored.stdout)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn('deployed=true', output.read_text())
                    self.assertLess(calls.index(f'smoke {new}'), calls.index(f'versions deploy {new}@100'))
                    self.assertIn(f'smoke unpinned {D}', calls)
                    self.assertIn(f'`{new}` at 100%', (folder / 'summary').read_text())


class ReportTests(unittest.TestCase):
    BASE = {'GITHUB_REPOSITORY': REPO, 'REPORT_TOKEN': 'checks-only', 'TRIGGER_SHA': C, 'SOURCE_ELIGIBLE': 'true',
            'SOURCE_REASON': 'newest main commit with successful Offline checks', 'SELECTED_SHA': D,
            'DEPLOY_RESULT': 'success', 'DEPLOY_HELD': 'false', 'DEPLOY_REASON': '', 'DEPLOYED': 'true', 'PRODUCTION_SHA': B}

    def report(self, error=None, **overrides):
        posts = []
        def respond(request, timeout):
            posts.append((request, json.loads(request.data), timeout))
            if error:
                raise error
            return io.BytesIO(b'{"id": 7}')
        with tempfile.TemporaryDirectory() as temp:
            summary = Path(temp) / 'summary'
            env = {**self.BASE, **overrides, 'GITHUB_STEP_SUMMARY': str(summary)}
            stdout = io.StringIO()
            code = 0
            with patch.dict(os.environ, env), patch('urllib.request.OpenerDirector.open', side_effect=respond), \
                    contextlib.redirect_stdout(stdout):
                try:
                    exec(compile(REPORT_SCRIPT, 'workflow-report', 'exec'), {'__name__': '__main__'})
                except SystemExit as stop:
                    code = stop.code or 0
            return code, posts, summary.read_text() if summary.exists() else '', stdout.getvalue()

    def test_deployed_reports_success_on_the_deployed_commit(self):
        code, posts, summary, _ = self.report()
        self.assertEqual(code, 0)
        request, body, timeout = posts[0]
        self.assertEqual(request.full_url, 'https://api.github.com/repos/' + REPO + '/check-runs')
        self.assertEqual(request.get_method(), 'POST')
        self.assertEqual(request.get_header('Authorization'), 'Bearer checks-only')
        self.assertEqual((body['name'], body['head_sha'], body['status'], body['conclusion']),
                         ('Cloudflare deploy', D, 'completed', 'success'))
        self.assertIn('Deploy to Cloudflare: deployed', summary)
        self.assertEqual(timeout, 15)

    def test_held_runs_report_neutral_never_success(self):
        cases = [({'SOURCE_ELIGIBLE': 'false', 'SELECTED_SHA': '', 'SOURCE_REASON': 'no commit among the newest 20',
                   'DEPLOY_RESULT': 'skipped', 'DEPLOYED': '', 'DEPLOY_HELD': ''}, C, 'no commit among the newest 20'),
                 ({'DEPLOY_HELD': 'true', 'DEPLOY_REASON': 'production already serves ' + D, 'DEPLOYED': ''}, D,
                  'production already serves ' + D),
                 ({'DEPLOY_RESULT': 'skipped', 'DEPLOYED': '', 'DEPLOY_HELD': ''}, D, 'did not run'),
                 ({'DEPLOYED': '', 'PRODUCTION_SHA': '', 'PRODUCTION_STATE': 'unconfigured'}, D, 'not configured'),
                 ({'DEPLOYED': '', 'PRODUCTION_SHA': '', 'PRODUCTION_STATE': 'known'}, D, 'reported no deployment'),
                 ({'DEPLOY_HELD': 'true', 'DEPLOYED': '', 'PRODUCTION_SHA': '', 'PRODUCTION_STATE': 'unknown',
                   'DEPLOY_REASON': 'the commit production serves could not be traced (split traffic)'}, D, 'could not be traced')]
        for overrides, sha, why in cases:
            with self.subTest(why=why):
                code, posts, summary, stdout = self.report(**overrides)
                self.assertEqual(code, 0)
                body = posts[0][1]
                self.assertEqual((body['conclusion'], body['head_sha']), ('neutral', sha))
                self.assertIn(why, body['output']['summary'] + body['output']['title'])
                self.assertIn('HELD (nothing deployed)', summary)
                self.assertIn(why, stdout)

    def test_a_verified_rollback_is_told_apart_from_other_failures(self):
        # production D: a manual redeploy of the live commit, rolled back to its own older Worker version.
        for rollback, production, title, heading in [
                ('confirmed', B, 'Rolled back: rollout of ' + D[:9] + ' failed', 'ROLLED BACK'),
                ('confirmed', D, 'Rolled back: rollout of ' + D[:9] + ' failed', 'ROLLED BACK'),
                ('unconfirmed', B, 'Deploy failed: rollback NOT confirmed', 'FAILED'),
                ('', B, 'Deploy failed: no rollback was run', 'FAILED')]:
            with self.subTest(rollback=rollback, production=production):
                code, posts, summary, stdout = self.report(DEPLOY_RESULT='failure', DEPLOYED='', ROLLBACK=rollback,
                                                           PRODUCTION_SHA=production)
                body = posts[0][1]
                self.assertEqual((code, body['conclusion'], body['head_sha']), (0, 'failure', D))
                self.assertEqual(body['output']['title'], title)
                self.assertIn('Deploy to Cloudflare: ' + heading + '\n', summary)
                self.assertIn(title, stdout)
                self.assertEqual('live again, serving ' + production in body['output']['summary'], rollback == 'confirmed')
                self.assertNotIn('not live', title + summary, 'the previous version can hold the same commit')
        self.assertIn('rollback: ${{ steps.rollback.outputs.result }}', DEPLOY_JOB)
        self.assertIn('ROLLBACK: ${{ needs.deploy.outputs.rollback }}', REPORT)

    def test_a_failed_check_run_write_warns_without_failing(self):
        code, posts, summary, stdout = self.report(error=URLError('denied'), DEPLOY_HELD='true', DEPLOYED='', DEPLOY_REASON='held')
        self.assertEqual((code, len(posts)), (0, 1))
        self.assertIn('::warning::Could not create the deploy check run', stdout)
        self.assertIn('HELD', summary)

    def test_report_job_is_check_write_only_and_runs_unless_cancelled(self):
        self.assertIn('needs: [source, deploy]', REPORT)
        self.assertIn("needs.source.result == 'success' && !cancelled()", REPORT)
        self.assertIn("(needs.deploy.result == 'success' || needs.deploy.result == 'skipped' || needs.deploy.result == 'failure')", REPORT)
        self.assertIn('    permissions:\n      checks: write\n    env:', REPORT)
        self.assertNotIn('secrets.', REPORT)
        self.assertNotIn('actions/checkout', REPORT)
        self.assertIn('REPORT_TOKEN: ${{ github.token }}', REPORT)
        self.assertIn('PRODUCTION_STATE: ${{ needs.deploy.outputs.production_state }}', REPORT)
        self.assertIn('production_state: ${{ steps.production.outputs.state }}', DEPLOY_JOB)

    def test_one_held_report_path(self):
        # #765's current-main-only `held` job and source output are folded into the report job.
        self.assertNotIn('\n  held:\n', WORKFLOW)
        self.assertNotIn('outputs.held', SOURCE)
        self.assertEqual(WORKFLOW.count("python3 - <<'PY'"), 2, 'the source selection and the report')


if __name__ == '__main__':
    unittest.main()
