"""The staging deploy (docs/staging.md): who can start it, which secrets it may read, and in what order it writes.

The repository is public, so the contract is that no pull request can reach the test account's keys and that this
workflow can never read a production one.
"""
import os
import re
import subprocess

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
    assert WORKFLOW[True] == {'push': {'branches': ['staging']}}
    assert JOB['if'] == ("github.event_name == 'push' && github.repository == 'Grahammmm/skippercast' "
                         "&& github.ref == 'refs/heads/staging'")
    assert list(WORKFLOW['jobs']) == ['deploy']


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
    for text in ('actions/checkout', 'pnpm install', 'pnpm build', 'install.sh', '--dry-run', 'read_back.sh'):
        step = STEPS[index(text)]
        assert 'secrets.' not in str(step), text
    assert STEPS[index('actions/checkout')]['with'] == {'ref': '${{ github.sha }}', 'persist-credentials': False}


def test_each_guard_comes_before_the_first_write():
    order = [index(text) for text in ('actions/checkout', 'plan.mjs plan "$GITHUB_SHA" 00000000', 'pnpm install',
                                      '--dry-run', 'account.mjs prepare', 'plan.mjs check', 'migrations apply', 'read_back.sh')]
    assert order == sorted(order) and len(set(order)) == len(order)
    writes = STEPS[index('migrations apply')]['run']
    assert writes.index('migrations apply') < writes.index('deploy --config') < writes.index('seed.sql')
    # Every Wrangler call uses the checked file.
    for line in TEXT.splitlines():
        if '"$WRANGLER"' in line:
            assert '--config wrangler.staging.json' in line, line


@pytest.mark.parametrize(('have', 'code'), [('true', 0), ('false', 1), ('', 1)])
def test_a_missing_key_stops_it_before_checkout_with_one_sentence(have, code):
    assert STEPS[0]['name'] == 'Stop before checkout while a key is missing'
    assert set(re.findall(r"secrets\.(\w+) != ''", STEPS[0]['env']['HAVE'])) == KEYS
    assert '||' not in STEPS[0]['env']['HAVE']
    done = subprocess.run(['bash', '-e'], input=STEPS[0]['run'], env={'PATH': os.environ['PATH'], 'HAVE': have},
                          capture_output=True, text=True, check=False)
    assert done.returncode == code
    assert len(done.stdout.splitlines()) == code and done.stdout.count('.') == code
