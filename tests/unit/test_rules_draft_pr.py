"""A changed official table becomes one draft pull request with the exact diff, against a real local remote."""
from datetime import datetime, timezone
import hashlib
import json
import subprocess
from pathlib import Path

import pytest

from scripts.rules_draft_pr import draft, draft_all, run
from scripts.rules_triage import triage
from skippercast.pipeline import cdfw_groundfish as tables
from skippercast.pipeline.regulation_review import jurisdiction_files
from tests._support import ROOT
from tests.unit.test_cdfw_groundfish import page

JURISDICTION = 'california-central'
DIGEST = 'a' * 64
URL = 'https://wildlife.ca.gov/Fishing/Ocean/Regulations/Groundfish-Summary'


def git(*args):
    return subprocess.run(['git', *map(str, args)], check=True, capture_output=True, text=True).stdout


def checkout(tmp_path, registry):
    """A clone of a local bare 'origin' holding just this jurisdiction, with ``registry`` as reviewed."""
    jurisdiction, _, path = jurisdiction_files(JURISDICTION, ROOT)
    seed = tmp_path / 'seed'
    for target, data in ((seed / 'jurisdictions' / f'{JURISDICTION}.json', jurisdiction),
                         (seed / path.relative_to(ROOT), registry)):
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n')
    git('init', '-q', '-b', 'main', seed)
    git('-C', seed, 'add', '.')
    git('-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'seed')
    git('clone', '-q', '--bare', seed, tmp_path / 'origin.git')
    git('clone', '-q', tmp_path / 'origin.git', tmp_path / 'clone')
    git('-C', tmp_path / 'clone', 'config', 'user.email', 't@example.invalid')
    return tmp_path / 'clone', path.relative_to(ROOT)


def stale_registry():
    """The real registry with one of this year's rockfish windows ending a day early."""
    registry = jurisdiction_files(JURISDICTION, ROOT)[1]
    year = str(tables.facts(page())['year'])
    window = next(w for w in registry['species']['rockfish']['windows'] if w['start'].startswith(year))
    window['end'] = window['end'][:8] + '01' if window['end'][8:] != '01' else window['end'][:8] + '02'
    return registry


class GitHub:
    """Real git, a remembered GitHub."""

    def __init__(self, fail_create=0):
        self.pulls, self.fail_create = {}, fail_create

    def __call__(self, command):
        if command[0] != 'gh':
            return run(command)
        branch = command[command.index('--head') + 1]
        if command[2] == 'list':
            return json.dumps([{'url': self.pulls[branch]['url']}] if branch in self.pulls else [])
        if self.fail_create:
            self.fail_create -= 1
            raise subprocess.CalledProcessError(1, 'gh')
        assert '--draft' in command and branch not in self.pulls
        self.pulls[branch] = {'url': f'https://example.invalid/pull/{len(self.pulls) + 1}',
                              'body': command[command.index('--body') + 1]}
        return self.pulls[branch]['url'] + '\n'


def test_a_changed_season_becomes_one_draft_with_only_that_diff(tmp_path, monkeypatch):
    judge = tables.judge
    monkeypatch.setattr(tables, 'judge', lambda registry, found, year=None: judge(registry, found, 2026))
    clone, registry_path = checkout(tmp_path, stale_registry())
    github = GitHub(fail_create=1)
    try:
        draft(clone, DIGEST, URL, [JURISDICTION], page(), run=github)
        raise AssertionError('the first create was meant to fail')
    except subprocess.CalledProcessError:
        pass
    branch = f'claude/age-7408-tables-{DIGEST[:12]}'
    head = git('-C', clone, 'ls-remote', 'origin', branch)
    assert draft(clone, DIGEST, URL, [JURISDICTION], page(), run=github) == 'https://example.invalid/pull/1'
    assert draft(clone, DIGEST, URL, [JURISDICTION], page(), run=github) == 'https://example.invalid/pull/1'
    assert len(github.pulls) == 1
    assert git('-C', clone, 'ls-remote', 'origin', branch) == head  # the half-made branch was reused, not remade
    git('-C', clone, 'fetch', '-q', 'origin')
    assert git('-C', clone, 'diff', '--name-only', 'origin/main', f'origin/{branch}').split() == [str(registry_path)]
    diff = git('-C', clone, 'diff', '--numstat', 'origin/main', f'origin/{branch}').split()
    assert int(diff[0]) <= 2 and int(diff[1]) <= 2
    body = github.pulls[branch]['body']
    assert URL in body and f'{JURISDICTION} rockfish windows' in body
    assert git('-C', clone, 'worktree', 'list').count('\n') == 1
    assert git('-C', clone, 'status', '--porcelain') == ''


def test_matching_rules_open_nothing(tmp_path, monkeypatch):
    judge = tables.judge
    monkeypatch.setattr(tables, 'judge', lambda registry, found, year=None: judge(registry, found, 2026))
    clone, _ = checkout(tmp_path, jurisdiction_files(JURISDICTION, ROOT)[1])
    github = GitHub()
    assert draft(clone, DIGEST, URL, [JURISDICTION], page(), run=github) is None
    assert github.pulls == {} and git('-C', clone, 'ls-remote', '--heads', 'origin').count('\n') == 1


def test_only_current_differing_bundles_are_offered_and_a_failure_is_reported(tmp_path):
    def bundle(digest, state):
        folder = tmp_path / 'proposals' / digest[:16]
        folder.mkdir(parents=True)
        (folder / 'meta.json').write_text(json.dumps({'url': URL, 'groundfish_tables': {JURISDICTION: {'state': state}}}))
        (tmp_path / 'pages' / digest).mkdir(parents=True)
        (tmp_path / 'pages' / digest / 'page.html').write_text('<html></html>')
    for digest, state in (('a' * 64, 'differs'), ('b' * 64, 'matches'), ('c' * 64, 'differs'), ('d' * 64, 'differs')):
        bundle(digest, state)
    offered = []

    def open_one(root, digest, url, idents, text):
        offered.append(digest[0])
        if digest[0] == 'c':
            raise subprocess.CalledProcessError(1, 'git')
        return 'https://example.invalid/pull/9'
    documents = {URL: {'changed': {'a' * 64, 'b' * 64, 'c' * 64}}}  # d's page has since moved on
    opened, problems = draft_all(tmp_path, tmp_path, documents, open_one=open_one)
    assert offered == ['a', 'c'] and opened == ['https://example.invalid/pull/9']
    assert problems == ['cccccccccccccccc: draft pull request failed (CalledProcessError)']


def test_a_retry_after_main_moved_describes_the_branch_it_opens(tmp_path, monkeypatch):
    judge = tables.judge
    monkeypatch.setattr(tables, 'judge', lambda registry, found, year=None: judge(registry, found, 2026))
    clone, registry_path = checkout(tmp_path, stale_registry())
    github = GitHub(fail_create=1)
    with pytest.raises(subprocess.CalledProcessError):
        draft(clone, DIGEST, URL, [JURISDICTION], page(), run=github)
    # Main now carries the reviewed rules, so a fresh proposal would have nothing to say.
    fixed = jurisdiction_files(JURISDICTION, ROOT)[1]
    (clone / registry_path).write_text(json.dumps(fixed, indent=2, ensure_ascii=False) + '\n')
    git('-C', clone, '-c', 'user.name=t', 'commit', '-q', '-am', 'main moves on')
    git('-C', clone, 'push', '-q', 'origin', 'HEAD:main')
    assert draft(clone, DIGEST, URL, [JURISDICTION], page(), run=github) == 'https://example.invalid/pull/1'
    said = github.pulls[f'claude/age-7408-tables-{DIGEST[:12]}']['body']
    assert URL in said and f'{JURISDICTION} rockfish windows' in said and DIGEST in said
    assert 'Signed-off-by' not in said and 'Co-Authored-By' not in said


def moved(body):
    """The spring opening a month later in every area table."""
    return (body.replace('Jan 1 - Mar 31', 'Jan 1 - April 30').replace('April 1 - December 31', 'May 1 - December 31')
            .replace('April 1 - June 30', 'May 1 - June 30'))


def chart(body, target):
    return body.replace('</main>', f'<p><a href="{target}">chart</a></p></main>')


@pytest.mark.parametrize('case, drafting, asked', [
    ('season', True, 0),              # the parser offers the whole change: no model call
    ('season and new date', True, 0),  # CDFW's own "Regulations Updated" date is not a rule
    ('season', False, 1),             # nobody would offer it, so it is read
    ('season and a note', True, 1),   # something the tables do not hold also changed
    ('season and a link', True, 1),
    ('season and a picture', True, 1),
    ('season and a note between table rows', True, 1),
    ('season and a note under the bag table', True, 1),
    ('season and a note in a cell left open', True, 1),
    ('season, no copy', True, 1),     # nothing to show the rest is as reviewed
    ('wording', True, 1),             # a table the parser cannot map
    ('bag', True, 1),                 # mapped, but the draft step edits no bag
])
def test_the_model_is_asked_only_about_what_no_draft_will_offer(tmp_path, monkeypatch, case, drafting, asked):
    judge = tables.judge
    monkeypatch.setattr(tables, 'judge', lambda registry, found, year=None: judge(registry, found, 2026))
    jurisdiction, registry, _ = jurisdiction_files(JURISDICTION, ROOT)
    before = chart(page(), 'chart-a')
    after = {'season': moved(before),
             'season and new date': chart(moved(page(updated='July 2, 2026')), 'chart-a'),
             'season and a note': moved(before).replace('</main>', '<p>Barbless hooks are now required.</p></main>'),
             'season and a link': chart(moved(page()), 'chart-b'),
             'season and a picture': moved(before).replace('</main>', '<img src="new-limits.png" alt=""></main>'),
             'season and a note between table rows': moved(before).replace('</tr>', '</tr><p>Barbless hooks only.</p>', 1),
             'season and a note under the bag table': moved(before).replace('</table>', 'Barbless hooks only.</table>', 1),
             'season and a note in a cell left open': moved(before).replace('<tr>', '<tr><td>Barbless hooks only.', 1),
             'season, no copy': moved(before),
             'wording': chart(page(rcg='Ten rockfish, see the new chart'), 'chart-a'),
             'bag': chart(page(bag='1 fish per person'), 'chart-a')}[case]
    approved = hashlib.sha256(before.encode()).hexdigest()
    registry = {**registry, 'reviewed_regions': [{'id': 'morro-bay'}], 'sources': {
        tables.SOURCE_ID: {**registry['sources'][tables.SOURCE_ID], 'approved_content_sha256': approved}}}
    if case != 'season, no copy':
        held = tmp_path / 'pages' / approved
        held.mkdir(parents=True)
        (held / 'page.html').write_text(before)
        (held / 'page.txt').write_text(before)
    digest, now = hashlib.sha256(after.encode()).hexdigest(), datetime(2026, 12, 23, 12, tzinfo=timezone.utc)

    def receipt(region, when):
        return {'checked_at': now.isoformat(), 'rules_watch': {'state': 'changed-needs-review'},
                'checks': {tables.SOURCE_ID: {'status': 'changed', 'content_sha256': digest}}, 'species': {}, 'areas': {}}

    def fetch(watch, source_id, folder, when):
        (folder / (source_id + '.html')).write_text(after)
        (folder / (source_id + '.txt')).write_text(after)
        return digest
    calls, offered = [], []

    def reader(prompt):
        calls.append(prompt)
        return '{"rule_change": false, "why": "wording only", "changes": [], "test": ""}'

    def drafts(archive, documents):
        offered.append(True)
        return [], []
    result = triage([(JURISDICTION, jurisdiction, registry)], tmp_path, now, receipt, fetch, pause=lambda seconds: None,
                    reader=reader, drafts=drafts if drafting else None)
    assert (len(calls), result['model_calls'], bool(offered)) == (asked, asked, drafting)
