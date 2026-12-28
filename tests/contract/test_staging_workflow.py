"""The staging deploy (docs/staging.md): who can start it, which secrets it may read, and in what order it writes.

The repository is public, so the contract is that no pull request can reach the test account's keys and that this
workflow can never read a production one.
"""
import json
import os
import re
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import yaml

from tests._support import ROOT

PATH = ROOT / '.github/workflows/deploy-staging.yml'
TEXT = PATH.read_text()
WORKFLOW = yaml.safe_load(TEXT)
JOB = WORKFLOW['jobs']['deploy']
STEPS = JOB['steps']
KEYS = {'BP_TEST_CLOUDFLARE_ACCOUNT_ID', 'BP_TEST_CLOUDFLARE_API_TOKEN', 'BP_TEST_PHONE_HASH_KEY',
        'BP_TEST_LINK_SIGNING_KEY', 'BP_TEST_SESSION_SIGNING_KEY', 'BP_TEST_TEST_CALLER_KEY'}


def index(text):
    found = [i for i, step in enumerate(STEPS) if text in step.get('run', '') + step.get('uses', '')]
    assert found, text
    return found[0]


def test_only_a_push_to_the_staging_branch_starts_it():
    # YAML reads the bare key `on` as True.
    assert WORKFLOW[True] == {'push': {'branches': ['staging', 'staging-read', 'staging-watch', 'staging-erase', 'staging-truth']}}
    assert JOB['if'] == ("github.event_name == 'push' && github.repository == 'Grahammmm/skippercast' "
                         "&& github.ref == 'refs/heads/staging'")
    assert list(WORKFLOW['jobs']) == ['deploy', 'read', 'watch', 'erase', 'truth']


def test_the_read_job_changes_nothing_and_holds_only_the_two_keys_it_needs():
    job = WORKFLOW['jobs']['read']
    assert job['if'] == JOB['if'].replace('refs/heads/staging', 'refs/heads/staging-read')
    assert 'env' not in job and 'permissions' not in job
    assert [step.get('uses', '').split('@')[0] for step in job['steps']] == ['actions/checkout', 'actions/setup-node', '']
    assert job['steps'][0] == STEPS[index('actions/checkout')] and job['steps'][1] == STEPS[index('actions/setup-node')]
    assert job['steps'][2]['run'].splitlines() == [f'node scripts/staging/account.mjs {c}' for c in ('clock', 'computing', 'entrance', 'truth')]
    assert set(re.findall(r'secrets\.(\w+)', str(job))) == {'BP_TEST_CLOUDFLARE_API_TOKEN', 'BP_TEST_CLOUDFLARE_ACCOUNT_ID'}
    # Waiting behind a deploy, a read would take the place of the next one.
    # The proof shares the deploy's queue: no version changes under it.
    assert WORKFLOW['concurrency'] == {'group': "deploy-${{ (github.ref_name == 'staging-watch' || github.ref_name == 'staging-erase' || github.ref_name == 'staging-truth') && 'staging' || github.ref_name }}", 'cancel-in-progress': False}


def test_the_watch_job_deploys_nothing_and_plays_only_on_the_commit_that_is_there():
    job, steps = WORKFLOW['jobs']['watch'], WORKFLOW['jobs']['watch']['steps']
    assert job['if'] == JOB['if'].replace('refs/heads/staging', 'refs/heads/staging-watch')
    assert job['env'] == JOB['env'] and 'permissions' not in job
    assert '"$WRANGLER"' not in str([step.get('run') for step in steps])
    # The same steps as the deploy's, with the same guards; only the last three are its own.
    for text in ('actions/checkout', 'actions/setup-node', 'pnpm/action-setup', 'pnpm install', 'deploy-tools/install.sh', 'account.mjs prepare', 'plan.mjs check', 'read_back.sh'):
        mine = [step for step in steps if text in step.get('run', '') + step.get('uses', '')]
        assert len(mine) == 1 and {**mine[0], 'name': ''} == {**STEPS[index(text)], 'name': ''}, text
    runs = [step.get('run', step.get('uses', '')) for step in steps]
    order = [next(i for i, run in enumerate(runs) if text in run) for text in ('pnpm install', 'account.mjs prepare', 'plan.mjs check', 'read_back.sh', 'random/uuid', 'watched.mjs "$SITE" "$GITHUB_SHA" "$MARK"', 'watched.mjs "$SITE" clear "$MARK"')]
    assert steps[order[-3]]['id'] == 'mark' and all(steps[i]['env']['MARK'] == '${{ steps.mark.outputs.run }}' for i in order[-2:])
    assert order == sorted(order) and order[-1] == len(steps) - 1
    assert [i for i, step in enumerate(steps) if 'secrets.' in str(step)] == [order[1], *order[-2:]]
    # Also after a cancelled run, and never when an earlier check stopped the job.
    assert steps[order[-2]]['id'] == 'play'
    assert [step.get('if') for step in steps if 'if' in step] == ["always() && steps.play.outcome != 'skipped' && steps.play.outcome != ''"] and 'if' in steps[-1]
    assert set(re.findall(r'secrets\.(\w+)', str(job))) == {'BP_TEST_CLOUDFLARE_API_TOKEN', 'BP_TEST_CLOUDFLARE_ACCOUNT_ID'}


def test_the_erase_job_deploys_nothing_and_each_key_is_only_where_it_is_needed():
    job, steps, watch = WORKFLOW['jobs']['erase'], WORKFLOW['jobs']['erase']['steps'], WORKFLOW['jobs']['watch']['steps']
    assert job['if'] == JOB['if'].replace('refs/heads/staging', 'refs/heads/staging-erase')
    assert 'env' not in job and 'permissions' not in job and 'WRANGLER' not in str(job)
    # Checkout, Node, pnpm, the install, the version check and the mark are the watch job's own steps.
    for text in ('actions/checkout', 'actions/setup-node', 'pnpm/action-setup', 'pnpm install', 'read_back.sh', 'random/uuid'):
        mine, theirs = ([step for step in some if text in step.get('run', '') + step.get('uses', '')] for some in (steps, watch))
        assert len(mine) == 1 and mine == theirs, text
    runs = [step.get('run', step.get('uses', '')) for step in steps]
    order = [next(i for i, run in enumerate(runs) if text in run) for text in ('pnpm install', 'pip install', 'account.mjs address', 'read_back.sh', 'random/uuid', 'erase.mjs "$SITE" "$GITHUB_SHA" "$MARK"', 'erase.mjs "$SITE" clear "$MARK"')]
    assert order == sorted(order) and order[-1] == len(steps) - 1
    assert runs[order[2]].splitlines() == ['node scripts/staging/account.mjs address', 'node scripts/staging/account.mjs usage']
    cloudflare = {'BP_TEST_CLOUDFLARE_API_TOKEN', 'BP_TEST_CLOUDFLARE_ACCOUNT_ID'}
    held = {i: set(re.findall(r'secrets\.(\w+)', str(step))) for i, step in enumerate(steps) if 'secrets.' in str(step)}
    assert held == {order[2]: cloudflare, order[-2]: cloudflare | {'BP_TEST_TEST_CALLER_KEY'}, order[-1]: cloudflare}
    assert steps[order[-2]]['id'] == 'play' and all(steps[i]['env']['MARK'] == '${{ steps.mark.outputs.run }}' for i in order[-2:])
    assert [step.get('if') for step in steps if 'if' in step] == ["always() && steps.play.outcome != 'skipped' && steps.play.outcome != ''"] and 'if' in steps[-1]
    # Never GitHub's own identity: the app would take that one for our computer's.
    assert 'id-token' not in TEXT


def test_the_truth_job_deploys_nothing_and_always_cleans_up():
    job, steps, erase = WORKFLOW['jobs']['truth'], WORKFLOW['jobs']['truth']['steps'], WORKFLOW['jobs']['erase']['steps']
    assert job['if'] == JOB['if'].replace('refs/heads/staging', 'refs/heads/staging-truth')
    assert 'env' not in job and 'permissions' not in job and 'WRANGLER' not in str(job)
    # The erase job's own steps, without Python, the version check and the caller's key. The proof names the version it saw.
    shared = [step for step in erase if not any(text in step.get('run', '') + step.get('uses', '') for text in ('setup-python', 'pip install', 'read_back.sh'))]
    assert steps[:-2] == shared[:-2] and len(steps) == len(shared)
    assert [step['run'] for step in steps[-2:]] == ['node scripts/staging/truth.mjs "$SITE" run "$MARK"', 'node scripts/staging/truth.mjs "$SITE" clear "$MARK"']
    assert steps[-2]['id'] == 'play' and steps[-1] == {**erase[-1], 'run': steps[-1]['run']}
    assert set(re.findall(r'secrets\.(\w+)', str(job))) == {'BP_TEST_CLOUDFLARE_API_TOKEN', 'BP_TEST_CLOUDFLARE_ACCOUNT_ID'}


def test_it_reads_the_test_keys_and_no_other_setting():
    body = '\n'.join(line for line in TEXT.splitlines() if not line.lstrip().startswith('#'))
    assert set(re.findall(r'\bsecrets\.(\w+)', body)) == KEYS
    assert 'secrets[' not in body and 'toJSON' not in body and 'secrets: inherit' not in body
    assert not re.search(r'\bvars\b', body)
    assert WORKFLOW['permissions'] == {'contents': 'read'} and 'permissions' not in JOB


def test_no_other_workflow_reads_the_test_keys():
    for path in sorted((ROOT / '.github/workflows').glob('*.y*ml')):
        if path != PATH:
            assert 'BP_TEST_' not in path.read_text(), path.name


def test_the_install_the_build_and_the_checkout_never_hold_a_key():
    assert 'env' not in WORKFLOW and JOB['env'] == {'WRANGLER_SEND_METRICS': 'false'}
    for text in ('actions/checkout', 'pnpm install', 'pnpm build', 'install.sh', '--dry-run', 'read_back.sh', 'prove.mjs trip', 'prove.mjs plant', 'prove.mjs feed "$SITE" test', 'prove.mjs feed "$SITE" live'):
        step = STEPS[index(text)]
        assert 'secrets.' not in str(step), text
    assert STEPS[index('actions/checkout')]['with'] == {'ref': '${{ github.sha }}', 'persist-credentials': False}


def test_each_guard_comes_before_the_first_write():
    order = [index(text) for text in ('actions/checkout', 'plan.mjs plan "$GITHUB_SHA" 00000000', 'pnpm install',
                                      '--dry-run', 'account.mjs prepare', 'plan.mjs check', 'migrations apply', 'read_back.sh', 'prove.mjs trip',
                                      'prove.mjs plant', 'object put', '"$SITE" test', 'object delete', '"$SITE" live')]
    assert order == sorted(order) and len(set(order)) == len(order)
    account = STEPS[index('account.mjs prepare')]['run']
    assert account.index('mjs address') < account.index('mjs usage') < account.index('mjs prepare')
    writes = STEPS[index('migrations apply')]['run']
    assert writes.index('migrations apply') < writes.index('deploy --config') < writes.index('seed.sql')
    # Every Wrangler call uses the checked file.
    for line in TEXT.splitlines():
        if '"$WRANGLER"' in line:
            assert '--config wrangler.staging.json' in line, line


def test_what_the_proof_puts_in_the_bucket_is_taken_away_and_only_from_the_checked_account():
    put, away = STEPS[index('object put')], STEPS[index('object delete')]
    names = re.findall(r'object put (\S+)', put['run'])
    assert names == ['skippercast-feeds-staging/conditions/latest.json', 'skippercast-feeds-staging/staging/test-feeds-on']
    assert sorted(re.findall(r'object delete (\S+)', away['run'])) == sorted(names)
    # After a refused account the step before it never ran, so nothing is deleted there.
    assert put['id'] == 'plant' and 'if' not in put
    assert away['if'] == "always() && (steps.plant.outcome == 'success' || steps.plant.outcome == 'failure')"
    assert [i for i, step in enumerate(STEPS) if 'if' in step] == [index('object delete')]


@pytest.mark.parametrize(('have', 'code'), [('true', 0), ('false', 1), ('', 1)])
def test_a_missing_key_stops_it_before_checkout_with_one_sentence(have, code):
    assert STEPS[0]['name'] == 'Stop before checkout while a key is missing'
    assert set(re.findall(r"secrets\.(\w+) != ''", STEPS[0]['env']['HAVE'])) == KEYS
    assert '||' not in STEPS[0]['env']['HAVE']
    done = subprocess.run(['bash', '-e'], input=STEPS[0]['run'], env={'PATH': os.environ['PATH'], 'HAVE': have},
                          capture_output=True, text=True, check=False)
    assert done.returncode == code
    assert len(done.stdout.splitlines()) == code and done.stdout.count('.') == code


COMMIT = 'a' * 40


@pytest.fixture
def site():
    """Staging and the live site as one made-up server: `run` is what each says its forecast run is."""
    run = {'/feeds/conditions/latest.json': 'run-1', '/live': 'run-1', 'test_feeds': False, 'etag': '"live-1"'}

    class Answer(BaseHTTPRequestHandler):
        def do_GET(self):
            path = self.path.split('?')[0]
            if path in run:
                body, kind = json.dumps({'run_id': run[path], 'generated_at': '2026-12-23T05:44:35Z'}), 'application/json'
            elif path == '/deploy.json':
                body, kind = json.dumps({'staging': True, 'commit': COMMIT, 'test_feeds': run['test_feeds']}), 'application/json'
            elif path == '/api/session':
                body, kind = '{}', 'application/json'
            else:
                body, kind = 'Disallow: /' if path == '/robots.txt' else '<p data-staging>', 'text/html'
            self.send_response(200)
            self.send_header('Content-Type', kind)
            self.send_header('X-Robots-Tag', 'noindex, nofollow')
            if path.startswith('/feeds/') and run['etag']:
                self.send_header('ETag', run['etag'])
            self.end_headers()
            self.wfile.write(body.encode())

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), Answer)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f'http://localhost:{server.server_port}', run
    server.shutdown()
    server.server_close()


def read_back(address):
    return subprocess.run(['bash', str(ROOT / 'scripts/staging/read_back.sh'), address, COMMIT], capture_output=True, text=True, check=False,
                          env={'PATH': os.environ['PATH'], 'STAGING_RETRY_SLEEP': '0', 'STAGING_LIVE_FEED': address + '/live'})


def test_the_read_back_passes_only_with_the_live_sites_own_forecast(site):
    address, run = site
    done = read_back(address)
    assert done.returncode == 0, done.stdout + done.stderr
    assert 'the same run as skippercast.com' in done.stdout
    # With made-up feeds switched on even the live site's own run is no proof: the file can say so and hold something else.
    for switch in (True, None):
        run['test_feeds'] = switch
        done = read_back(address)
        assert done.returncode == 1
        assert 'made-up feeds are switched on' in done.stdout
    run['test_feeds'] = False
    # The switch is off, but a cache or another instance still answers with the made-up file, and it carries the live run.
    for etag in ('"test-1"', 'W/"test-1"', '"1"', None):
        run['etag'] = etag
        done = read_back(address)
        assert done.returncode == 1, etag
        assert "didn't come from the live site" in done.stdout
    run['etag'] = 'W/"live-1"'
    assert read_back(address).returncode == 0
    # Another run, or a forecast without one, is not the live site's.
    for planted in ('made-up', None):
        run['/feeds/conditions/latest.json'] = planted
        done = read_back(address)
        assert done.returncode == 1
        assert "its forecast isn't the live site's" in done.stdout
    assert 'STAGING_LIVE_FEED' not in TEXT
