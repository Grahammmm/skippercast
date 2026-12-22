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

HEAD = ''.join('<tr>' + ''.join(f'<{cell}>{value}</{cell}>' for value in row) + '</tr>'
               for cell, row in (('th', tables.AREA_HEADER), ('td', (tables.NEARSHORE_SPECIES, tables.OTHER_SPECIES))))
RCG = ('10 fish in combination per person, except: Copper rockfish (PDF): 1 fish per person Vermilion/sunset rockfish '
       '(PDF): 4 fish per person combined in Northern Management Area 2 fish per person combined in all other areas '
       'Canary rockfish (PDF): 2 fish per person')
LINE = (' Take is prohibited {} of the 50 fathom (300 feet) Rockfish Conservation Area boundary line, which is a series '
        'of connected waypoints defined in Federal regulations (50 CFR Part 660, Subpart C)')
CLOSED = 'Closed - unlawful to possess in all waters'
INSHORE = '50 Fathom - Inshore Only' + LINE.format('seaward')
OFFSHORE = '50 Fathom - Offshore Only' + LINE.format('shoreward')
OPEN_YEAR = [('Jan 1 - Mar 31', CLOSED, CLOSED), ('April 1 - December 31', 'Open all depths', 'Open all depths')]
SOUTHERN = [('Jan 1 - Mar 31', CLOSED, CLOSED), ('April 1 - June 30', 'Open All Depths', 'Open All Depths'),
            ('July 1 - Sep 30', INSHORE, INSHORE), ('Oct 1 - Dec 31', CLOSED, OFFSHORE)]


def page(southern=SOUTHERN, updated='June 23, 2026', bag='2 fish per person', size='22" total length', rcg=RCG):
    parts = [f'<main><h2>Regulations</h2><p><strong>Regulations Updated {updated}. <!-- note --></strong></p>',
             f'<h2>Statewide Daily Bag Limits</h2><table><caption>{tables.STATEWIDE_TITLE}</caption>'
             + ''.join('<tr>' + ''.join(f'<td>{value}</td>' for value in row) + '</tr>' for row in (
                 tables.STATEWIDE_HEADER, (tables.RCG_REST[0], rcg, *tables.RCG_REST[1:]),
                 (tables.LINGCOD_REST[0], bag, size, tables.LINGCOD_REST[1]))) + '</table>']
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
    assert tables.assess(registry(), page(), 2026) == {
        'state': 'matches', 'year': 2026, 'differences': [], 'compared': list(tables.COMPARED)}


def test_a_match_names_what_was_compared_so_an_unread_change_is_not_vouched_for():
    changed = registry()
    reef = changed['species']['rockfish']
    reef['size'] = '1 in minimum total length'
    reef['details'] = ['Keep up to 99 copper rockfish.']
    result = tables.assess(changed, page(), 2026)
    assert result['state'] == 'matches'
    assert result['compared'] == ['lingcod season dates', 'rockfish season dates', 'lingcod bag total',
                                  'rockfish bag total', 'lingcod minimum size']


def test_last_years_tables_never_match_and_the_report_says_so():
    result = tables.assess(registry(), page(), 2027)
    assert result == {'state': 'not-mapped', 'reason': "the page's tables are for 2026, not 2027"}
    receipt = {'jurisdiction_id': 'california-southern', 'reviewed_at': 'then', 'valid_through': 'later',
               'rules_review_status': 'reviewed', 'valid_for_current_date': True, 'checks': {}, 'review_required': [],
               'species': {}, 'areas': {}, 'groundfish_tables': result}
    lines, attention = _region_lines('san-diego', receipt)
    assert attention and "CDFW groundfish tables: not compared (the page's tables are for 2026, not 2027)." in lines
    receipt['groundfish_tables'] = tables.assess(registry(), page(), 2026)
    assert any('sub-limits and other rules not compared' in line for line in _region_lines('san-diego', receipt)[0])


def test_a_moved_season_date_is_named_exactly_and_proposed_without_touching_anything_else():
    moved = [SOUTHERN[0], ('April 1 - May 31', 'Open All Depths', 'Open All Depths'),
             ('June 1 - Sep 30', INSHORE, INSHORE), SOUTHERN[3]]
    before = registry()
    result = tables.assess(before, page(moved), 2026)
    assert result['state'] == 'differs'
    assert [(d['species'], d['field']) for d in result['differences']] == [('lingcod', 'windows'), ('rockfish', 'windows')]
    assert result['differences'][0]['official'][:2] == [('2026-04-01', '2026-05-31', None),
                                                       ('2026-06-01', '2026-09-30', 'shoreward-50fm')]
    proposed = tables.propose(before, result['differences'], result['year'])
    assert tables.compare(proposed, tables.read(page(moved))) == []
    assert before == registry()
    assert proposed['species']['lingcod']['bag'] == '2 per person daily'


def test_a_new_bag_limit_is_reported_and_left_for_a_reviewer_to_word():
    result = tables.assess(registry(), page(bag='1 fish per person'), 2026)
    assert result['differences'] == [{'species': 'lingcod', 'field': 'bag', 'registry': '2 per person daily', 'official': 1}]


@pytest.mark.parametrize('body', [
    page([SOUTHERN[0], ('April 1 - December 31', 'Open all depths', 'Open shoreward of 30 fathoms')]),
    page(SOUTHERN[:3]),
    page([SOUTHERN[0], SOUTHERN[2], SOUTHERN[3]]),
    page([SOUTHERN[0], ('April 1 - December 31', INSHORE, OFFSHORE)]),
    page([SOUTHERN[0], ('April 1 - December 31', 'Open all depths', 'Open all depths except closed to lingcod')]),
    page([SOUTHERN[0], *SOUTHERN[1:2], ('July 1 - Sep 30', INSHORE + ' Lingcod may not be taken.', INSHORE), SOUTHERN[3]]),
    page(bag='2 fish per person except lingcod prohibited'),
    page(size='22" total length except 30" minimum in one area'),
    page(rcg=RCG.replace('Canary rockfish (PDF): 2', 'Canary rockfish (PDF): 1')),
    page().replace('olive rockfishes', 'olive rockfishes (kelp closed)', 1),
    page().replace('</table>', '<tr><td>All groundfish</td><td>0</td><td></td></tr></table>', 1),
    page().replace(tables.RCG_REST[0], tables.RCG_REST[0] + ' except rockfish prohibited'),
    page().replace(tables.RCG_REST[1], '20 inches minimum'),
    page().replace(tables.RCG_REST[2], tables.RCG_REST[2] + ' except whole fish'),
    page().replace(tables.LINGCOD_REST[1], 'Fillets prohibited'),
    page().replace(tables.AREA_HEADER[0], tables.AREA_HEADER[0] + ' except rockfish prohibited', 1),
    page().replace(tables.AREA_HEADER[1], tables.AREA_HEADER[1] + ' (closed)', 1),
    page().replace(f'<td>{tables.STATEWIDE_HEADER[1]}</td>', '<td>Emergency Daily Bag Limit</td>'),
    page().replace('Summary <sup>', 'Summary (suspended) <sup>', 1),
    page(updated='December 28, 2026'),
    page().replace('Central Management Area', 'Middle Area'),
    '<main>Access Denied</main>',
])
def test_anything_the_rule_cannot_read_exactly_goes_to_a_reader(body):
    result = tables.assess(registry(), body, 2026)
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
               'species': {}, 'areas': {}, 'groundfish_tables': tables.judge(registry(), found, 2026)}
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


def test_the_command_writes_only_a_new_proposal_file_and_never_over_anything(tmp_path, capsys, monkeypatch):
    judge = tables.judge
    monkeypatch.setattr(tables, 'judge', lambda registry, found, year=None: judge(registry, found, 2026))
    saved, target, proposal = tmp_path / 'page.html', tmp_path / 'regulations.json', tmp_path / 'proposal.json'
    saved.write_text(page([SOUTHERN[0], ('April 1 - December 31', 'Open all depths', 'Open all depths')]))
    target.write_text(json.dumps(registry()))
    command = ['--registry', str(target), '--page', str(saved)]
    assert tables.main(command) == 0 and not proposal.exists() and '"differs"' in capsys.readouterr().out
    assert tables.main([*command, '--proposal', str(proposal)]) == 0
    assert json.loads(proposal.read_text())['species']['lingcod']['windows'] == [{'start': '2026-04-01', 'end': '2026-12-31'}]
    proposal.write_text('a reviewer edited this')
    for losing in (proposal, target):
        before = losing.read_text()
        assert tables.main([*command, '--proposal', str(losing)]) == 1 and losing.read_text() == before
    assert json.loads(target.read_text()) == registry()
