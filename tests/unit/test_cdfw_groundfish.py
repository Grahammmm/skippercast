"""CDFW's groundfish tables read by rule: what matches, what differs, and what is left to a reader (AGE-7408).

The page below copies the layout of the Groundfish Summary page; its rows are test values.
"""
from datetime import datetime, timezone
import json
from unittest.mock import patch

import pytest

from scripts import refresh_regions
from scripts.report_regulations import _region_lines
from skippercast.pipeline import cdfw_groundfish as tables
from skippercast.pipeline.regulations import watch_jobs

HEAD = ('<tr><th>Nearshore (PDF) Rockfish, Cabezon, and Greenlings</th>'
        '<th>Shelf (PDF) and Slope (PDF) Rockfish and Lingcod</th></tr>'
        '<tr><td>Nearshore Rockfish: black, blue</td><td>Shelf Rockfish: bocaccio. Lingcod (§28.27)</td></tr>')
CLOSED = 'Closed - unlawful to possess in all waters'
INSHORE = '50 Fathom - Inshore Only Take is prohibited seaward of the line'
OFFSHORE = '50 Fathom - Offshore Only Take is prohibited shoreward of the line'
OPEN_YEAR = [('Jan 1 - Mar 31', CLOSED, CLOSED), ('April 1 - December 31', 'Open all depths', 'Open all depths')]
SOUTHERN = [('Jan 1 - Mar 31', CLOSED, CLOSED), ('April 1 - June 30', 'Open All Depths', 'Open All Depths'),
            ('July 1 - Sep 30', INSHORE, INSHORE), ('Oct 1 - Dec 31', CLOSED, OFFSHORE)]


def page(southern=SOUTHERN, updated='June 23, 2026', bag='2 fish per person'):
    parts = [f'<main><h2>Regulations</h2><p><strong>Regulations Updated {updated}. <!-- note --></strong></p>',
             '<h2>Statewide Daily Bag Limits</h2><table><caption>Groundfish Regulations For All Anglers and Spearfishing'
             ' Divers</caption><tr><th>Species</th><th>Daily Bag Limit</th><th>Min. Size Limit</th></tr>'
             '<tr><td>RCG Complex includes all species of Rockfishes</td><td>10 fish in combination per person, except'
             f':</td><td>None</td></tr><tr><td>Lingcod (§28.27)</td><td>{bag}</td><td>22" total length</td></tr></table>']
    for area in tables.AREAS.values():
        rows = ''.join(f'<tr><td><strong>{when}: {left}</strong></td><td><strong>{when}: {right}</strong></td></tr>'
                       for when, left, right in (southern if area == 'Southern' else OPEN_YEAR))
        parts.append(f'<h3>{area} Management Area Recreational Groundfish Regulations Summary <sup>1</sup></h3>'
                     f'<p>footprint</p><table>{HEAD}{rows}</table>')
    return ''.join(parts) + '</main>'


def registry():
    windows = [{'start': '2026-04-01', 'end': '2026-06-30'},
               {'start': '2026-07-01', 'end': '2026-09-30', 'restriction': 'inside', 'access': 'shoreward-50fm'},
               {'start': '2026-10-01', 'end': '2026-12-31', 'restriction': 'outside', 'access': 'seaward-50fm'}]
    card = {'bag': '10 total rockfish per person', 'size': 'No minimum length', 'windows': windows}
    return {'jurisdiction_id': 'california-southern', 'species': {
        'rockfish': card, 'lingcod': {**card, 'bag': '2 per person daily', 'size': '22 in minimum total length.'}}}


def test_a_page_whose_prose_changed_but_whose_tables_did_not_matches_the_reviewed_rules():
    assert tables.assess(registry(), page()) == {'state': 'matches', 'year': 2026, 'differences': []}


def test_a_moved_season_date_is_named_exactly_and_proposed_without_touching_anything_else():
    moved = [SOUTHERN[0], ('April 1 - May 31', 'Open All Depths', 'Open All Depths'),
             ('June 1 - Sep 30', INSHORE, INSHORE), SOUTHERN[3]]
    before = registry()
    result = tables.assess(before, page(moved))
    assert result['state'] == 'differs'
    assert [(d['species'], d['field']) for d in result['differences']] == [('lingcod', 'windows'), ('rockfish', 'windows')]
    assert result['differences'][0]['official'][:2] == [('2026-04-01', '2026-05-31', None),
                                                       ('2026-06-01', '2026-09-30', 'shoreward-50fm')]
    proposed = tables.propose(before, result['differences'], result['year'])
    assert tables.compare(proposed, tables.read(page(moved))) == []
    assert before == registry()
    assert proposed['species']['lingcod']['bag'] == '2 per person daily'


def test_a_new_bag_limit_is_reported_and_left_for_a_reviewer_to_word():
    result = tables.assess(registry(), page(bag='1 fish per person'))
    assert result['differences'] == [{'species': 'lingcod', 'field': 'bag', 'registry': '2 per person daily', 'official': 1}]


@pytest.mark.parametrize('body', [
    page([SOUTHERN[0], ('April 1 - December 31', 'Open all depths', 'Open shoreward of 30 fathoms')]),
    page(SOUTHERN[:3]),
    page([SOUTHERN[0], SOUTHERN[2], SOUTHERN[3]]),
    page([SOUTHERN[0], ('April 1 - December 31', INSHORE, OFFSHORE)]),
    page(updated='December 28, 2026'),
    page().replace('Central Management Area', 'Middle Area'),
    '<main>Access Denied</main>',
])
def test_anything_the_rule_cannot_read_exactly_goes_to_a_reader(body):
    result = tables.assess(registry(), body)
    assert result['state'] == 'not-mapped' and result['reason']


def test_the_daily_collection_keeps_the_tables_and_the_report_says_when_they_differ():
    class Saved:
        def get(self, url):
            return page(bag='1 fish per person')

    watch = {'rules-groundfish': {'name': 'CDFW groundfish', 'url': 'https://wildlife.ca.gov/x', 'keywords': ['Lingcod']}}
    collected = watch_jobs(watch)[0][5](Saved())
    assert collected['normalization'] == 'text-and-links-v4'
    found = json.loads(json.dumps(collected['tables']))  # as read back from the published feed
    receipt = {'jurisdiction_id': 'california-southern', 'reviewed_at': 'then', 'valid_through': 'later',
               'rules_review_status': 'reviewed', 'valid_for_current_date': True, 'checks': {}, 'review_required': [],
               'species': {}, 'areas': {}, 'groundfish_tables': tables.judge(registry(), found)}
    lines, attention = _region_lines('san-diego', receipt)
    assert attention and 'CDFW groundfish tables DIFFER from the reviewed rules: lingcod bag' in lines


@pytest.mark.parametrize('status, expected', [('ok', 'differs'), ('unavailable', None)])
def test_the_region_receipt_carries_the_verdict_only_for_a_page_read_today(tmp_path, status, expected):
    now = datetime(2026, 12, 22, tzinfo=timezone.utc)
    reviewed = {**registry(), 'sources': {}, 'revision': 'r', 'reviewed_at': '2026-12-22T00:00:00Z', 'timezone': 'America/Los_Angeles',
                'valid_from': '2026-01-01', 'valid_through': '2026-12-31', 'schema_version': 1}
    for card in reviewed['species'].values():
        card.update(name='Fish', season='s', source_ids=['rules-groundfish'])
    reviewed['sources'] = {'rules-groundfish': {'url': 'https://wildlife.ca.gov/x'}}
    source = {'status': status, 'url': 'https://wildlife.ca.gov/x', 'data': {'tables': tables.facts(page(bag='1 fish per person'))}}
    feed = {'generated_at': '2026-12-22T00:00:00Z', 'completed_at': '2026-12-22T00:00:00Z', 'health': {'status': 'ok', 'issues': []},
            'regulations': reviewed, 'sources': {'rules-groundfish': source}}
    written = {}
    with patch.object(refresh_regions, 'daily', return_value=feed), \
            patch.object(refresh_regions, 'atomic_json', lambda path, value, **_: written.update({path.name: value})):
        refresh_regions.refresh_region('daily', {'id': 'synthetic', 'species': ['lingcod']}, tmp_path, None, now, 'synthetic')
    assert written['regulations-health.json'].get('groundfish_tables', {}).get('state') == expected


def test_the_command_writes_the_proposal_only_when_asked(tmp_path, capsys):
    saved, target = tmp_path / 'page.html', tmp_path / 'regulations.json'
    saved.write_text(page([SOUTHERN[0], ('April 1 - December 31', 'Open all depths', 'Open all depths')]))
    target.write_text(json.dumps(registry()))
    tables.main(['--registry', str(target), '--page', str(saved)])
    assert json.loads(target.read_text()) == registry() and '"differs"' in capsys.readouterr().out
    tables.main(['--registry', str(target), '--page', str(saved), '--write'])
    assert json.loads(target.read_text())['species']['lingcod']['windows'] == [{'start': '2026-04-01', 'end': '2026-12-31'}]
