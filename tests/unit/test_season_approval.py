"""K-15: two names on a changed page, Graham's yes on a changed meaning, and one card for each changed page.

Made-up pages only. ``cycle()`` is also what tests/test_season_not_confirmed.mjs gives the trip check, through the
committed fixture, so the approval made here is the one that turns a species back to "reviewed" there.
"""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import json
import re

import pytest

from scripts.rules_triage import triage
from skippercast.pipeline.parsers import page_watch
from skippercast.pipeline.regulation_review import approved_registry
from skippercast.pipeline.regulations import content_hash, regulatory_snapshot
from skippercast.pipeline.rules_card import NOT_CONFIRMED
from tests._support import FIXTURES, ROOT

NOW = datetime(2027, 3, 20, 18, tzinfo=timezone.utc)
HOST = 'https://wildlife.ca.gov/'
CYCLE = FIXTURES / 'regulations' / 'season-approval-cycle.json'
NAMES = {'rules-lingcod': 'Lingcod page', 'rules-halibut': 'Halibut page', 'rules-book': 'Booklet'}
READ = {'read_by': 'Reader One', 'checked_by': 'Checker Two', 'page_date': '2027-03-18', 'meaning': 'same meaning'}
YES = {'meaning': 'meaning changed', 'graham_yes': {'card': 'card-41', 'date': '2027-03-19'}}


def page(rule, footer='News Room'):
    return f'<html><body><main><h1>Fishing rules</h1><p>{rule}</p></main><footer>{footer}</footer></body></html>'


PAGES = {'rules-lingcod': page('Lingcod is open April 1. Two fish a day.'), 'rules-halibut': page('Halibut is open all year.'),
         'rules-book': page('General rules.')}
JURISDICTION = {'id': 'test-coast', 'authority_hosts': ['wildlife.ca.gov'], 'required_source_ids': ['rules-book'],
                'watches': {i: {'url': HOST + i, 'name': name, 'keywords': ['rules']} for i, name in NAMES.items()}}


def packet(pages, now=NOW):
    return {'jurisdiction_id': 'test-coast', 'sources': {i: {
        'url': HOST + i, 'status': 'ok', 'checked_at': now.isoformat(), 'data_retrieved_at': (now - timedelta(minutes=5)).isoformat(),
        'data': page_watch(body, ['rules'])} for i, body in pages.items()}}


def species(name, source, start):
    return {'name': name, 'season': f'Opens {start}', 'windows': [{'start': start, 'end': '2027-12-31'}], 'bag': '2 a day',
            'size': '22 in', 'methods': {'rod': {'note': 'Two hooks.'}}, 'details': ['Carry a descending device.'],
            'source_ids': ['rules-book', source]}


def registry():
    """The rules as last approved, with every page as it then was."""
    data = {'schema_version': 1, 'jurisdiction_id': 'test-coast', 'authority_hosts': ['wildlife.ca.gov'],
            'valid_from': '2027-01-01', 'valid_through': '2027-12-31', 'timezone': 'America/Los_Angeles',
            'reviewed_regions': [{'id': 'north-bay'}, {'id': 'south-bay'}],
            'species': {'lingcod': species('Lingcod', 'rules-lingcod', '2027-01-01'),
                        'halibut': species('Halibut', 'rules-halibut', '2027-01-01')},
            'sources': {i: {'name': name, 'url': HOST + i, 'normalization': 'text-and-links-v4',
                            'approved_content_sha256': page_watch(PAGES[i], ['rules'])['content_sha256']}
                        for i, name in NAMES.items()}}
    return {**data, 'approved_rules_content_sha256': content_hash(data)}


def decision(rules, seen, **words):
    """Every source approved as it is in the packet. ``words`` holds what is said of one changed page."""
    return {'jurisdiction_id': 'test-coast', 'revision': 'test', 'reviewed_at': NOW.isoformat(),
            'rules_content_sha256': content_hash(rules), 'reviewed_species': list(rules['species']),
            'sources': {i: {'decision': 'approve', 'content_sha256': record['data']['content_sha256'],
                            'note': 'Read in a test, nothing real.', **words.get(i.replace('-', '_'), {})}
                        for i, record in seen['sources'].items()}}


CHANGED = {**PAGES, 'rules-lingcod': page('Lingcod is open April 1. Two fish each day.')}


def approve(rules=None, before=None, pages=CHANGED, **words):
    rules, seen = rules or registry(), packet(pages)
    return approved_registry(rules, JURISDICTION, seen, decision(rules, seen, **words), NOW, before=before or registry())


def cycle():
    changed = regulatory_snapshot(packet(CHANGED)['sources'], NOW, registry())
    footer = {**PAGES, 'rules-lingcod': page('Lingcod is open April 1. Two fish a day.', 'Newsroom')}
    # Every region that goes by this rule gets its own copy of the same day's checks.
    return {'before': regulatory_snapshot(packet(PAGES)['sources'], NOW, registry()), 'changed': changed,
            'footer_only': regulatory_snapshot(packet(footer)['sources'], NOW, registry()),
            'approved': approve(rules_lingcod=READ), 'message': NOT_CONFIRMED}


def test_the_trip_check_is_tested_with_what_the_approval_really_writes():
    assert json.loads(CYCLE.read_text()) == json.loads(json.dumps(cycle()))


def test_a_changed_page_blocks_its_own_species_and_a_right_approval_brings_it_back():
    states = {name: {i: c['status'] for i, c in value['checks'].items()} for name, value in cycle().items() if name != 'message'}
    same = dict.fromkeys(NAMES, 'unchanged')
    assert states == {'before': same, 'changed': {**same, 'rules-lingcod': 'changed'}, 'footer_only': same, 'approved': same}


@pytest.mark.parametrize('words, message', [
    ({'read_by': None}, 'who read it'),
    ({'read_by': '  '}, 'who read it'),
    ({'checked_by': None}, 'who checked it'),
    ({'checked_by': 'Reader One'}, 'same name'),
    ({'checked_by': ' READER  one '}, 'same name'),
    ({'page_date': None}, "page's own date"),
    ({'page_date': 'last week'}, "page's own date"),
    ({'page_date': '2027-02-30'}, "page's own date"),
    ({'page_date': '2027-03-21'}, 'after the review'),
    ({'meaning': None}, '"same meaning" or "meaning changed"'),
    ({'meaning': 'fine'}, '"same meaning" or "meaning changed"'),
    ({'meaning': 'meaning changed'}, "Graham's yes"),
    ({'meaning': 'meaning changed', 'graham_yes': True}, "Graham's yes"),
    ({'meaning': 'meaning changed', 'graham_yes': {'card': ' ', 'date': '2027-03-19'}}, "number of Graham's card"),
    ({'meaning': 'meaning changed', 'graham_yes': {'card': 'card-41'}}, "date of Graham's yes"),
    ({'meaning': 'meaning changed', 'graham_yes': {'card': 'card-41', 'date': '2027-03-21'}}, 'after the review'),
    ({'meaning': 'meaning changed', 'graham_yes': {'card': 'card-41', 'date': '2027-03-17'}}, 'older than the page'),
])
def test_an_approval_that_lacks_something_is_refused_and_says_what(words, message):
    with pytest.raises(ValueError, match=re.escape(message)) as refused:
        approve(rules_lingcod={**READ, **words})
    assert 'rules-lingcod' in str(refused.value)


def test_what_is_enough():
    approve(rules_lingcod={**READ, 'page_date': 'the page gives no date'})
    approve(rules_lingcod={**READ, **YES})
    approve(pages=PAGES)  # nothing changed: nobody is named
    longer = {**registry(), 'valid_through': '2028-03-31'}
    approve(rules=longer, pages=PAGES)  # unchanged rules, extended
    # A page put on hold stays unconfirmed, so nobody has to have read it.
    rules, seen = registry(), packet(CHANGED)
    held = decision(rules, seen, rules_lingcod={'decision': 'hold'})
    result = approved_registry(rules, JURISDICTION, seen, held, NOW, before=registry())
    assert result['checks']['rules-lingcod']['status'] == 'unreviewed'


@pytest.mark.parametrize('change', [
    {'windows': [{'start': '2027-05-01', 'end': '2027-12-31'}]}, {'season': 'Opens May 1'}, {'bag': '1 a day'}, {'size': '24 in'},
    {'methods': {'rod': {'note': 'One hook.'}}}, {'details': ['One line only.']},
])
def test_a_changed_rule_is_never_called_the_same_meaning(change):
    rules = registry()
    rules['species']['lingcod'].update(change)
    with pytest.raises(ValueError, match='Lingcod: .*' + next(iter(change)) + '.* meaning changed'):
        approve(rules=rules, rules_lingcod=READ)
    # Graham's yes for another fish's page does not cover it, his yes for this page does.
    with pytest.raises(ValueError, match='Lingcod'):
        approve(rules=rules, rules_lingcod=READ, rules_halibut={**READ, **YES})
    approve(rules=rules, rules_lingcod={**READ, **YES})


def test_dates_and_numbers_cannot_change_later_without_a_page_either():
    for change in ({'windows': [{'start': '2027-05-01', 'end': '2027-12-31'}]}, {'bag': '3 a day'}, {'size': '20 in'}):
        rules = registry()
        rules['species']['lingcod'].update(change)
        with pytest.raises(ValueError, match='Lingcod'):
            approve(rules=rules, pages=PAGES)
        approve(rules=rules, pages=PAGES, rules_lingcod={**READ, **YES})
    rules = registry()
    rules['species']['lingcod'].update(bag='2 each day', details=['Keep a descending device ready.'])
    approve(rules=rules, pages=PAGES)  # better wording of the same rule


def test_the_comparison_needs_the_rules_as_last_approved():
    rules, seen = registry(), packet(PAGES)
    rules['species']['lingcod']['bag'] = '9 a day'
    with pytest.raises(ValueError, match='--before'):
        approved_registry(rules, JURISDICTION, seen, decision(rules, seen), NOW)
    with pytest.raises(ValueError, match='not an approved registry'):
        approve(rules=rules, before=rules, pages=PAGES)
    # A second run on the file that the first one wrote still compares with the last approval.
    first = approve(rules_lingcod=READ)
    with pytest.raises(ValueError, match='who read it'):
        approve(rules=first)


def test_decisions_made_before_this_are_kept_and_cannot_be_applied():
    old = [json.loads(p.read_text()) for p in (ROOT / 'jurisdictions/reviews').glob('2026-*.json')]
    assert len(old) >= 30 and not any('read_by' in choice for d in old for choice in d['sources'].values())
    rules, seen = registry(), packet(CHANGED)
    for record in old:
        with pytest.raises(ValueError):
            approved_registry(rules, JURISDICTION, seen, record, NOW, before=registry())


# The card.

class Official:
    """The lingcod page, and the receipts the daily job would publish about it for two regions."""

    def __init__(self, text):
        self.old, self.text, self.unread, self.earlier = text, text, [], {}

    def fetch(self, watch, source_id, folder, now):
        (folder / 'rules-lingcod.txt').write_text(self.text)
        return hashlib.sha256(self.text.encode()).hexdigest()

    def receipt(self, region, now):
        if region in self.unread:
            raise OSError('offline')
        text, read = self.earlier.get(region, self.text), now - timedelta(hours=region in self.earlier)
        digest = hashlib.sha256(text.encode()).hexdigest()
        return {'checked_at': now.isoformat(), 'areas': {},
                'checks': {'rules-lingcod': {'status': 'unchanged' if text == self.old else 'changed', 'content_sha256': digest,
                                             'data_retrieved_at': read.isoformat()}},
                'species': {'lingcod': {'name': 'Lingcod', 'required_sources': ['rules-lingcod']},
                            'halibut': {'name': 'Halibut', 'required_sources': ['rules-halibut']}}}

    def run(self, archive, day=0, areas=(('north-bay', 'south-bay'),)):
        rules = registry()
        rules['sources'] = {'rules-lingcod': {**rules['sources']['rules-lingcod'],
                                              'approved_content_sha256': hashlib.sha256(self.old.encode()).hexdigest()}}
        # One area with both regions, or two areas that each approved the page for a region of their own.
        found = [(f'test-coast-{n}', JURISDICTION, {**rules, 'jurisdiction_id': f'test-coast-{n}', 'reviewed_regions': [{'id': r} for r in area]})
                 for n, area in enumerate(areas)]
        return triage(found, archive, NOW + timedelta(days=day), self.receipt, self.fetch,
                      pause=lambda seconds: None)


OLD = 'Updated March 1, 2027. Lingcod is open <April 1>. Two fish a day. Carry a descending device.\n'


def cards(archive):
    return sorted((archive / 'cards').glob('*/card.json'))


def test_a_changed_page_makes_one_card_with_both_texts_and_what_it_touches(tmp_path):
    official = Official(OLD)
    assert official.run(tmp_path)['cards'] == [] and cards(tmp_path) == []
    official.text = OLD.replace('April 1', 'May 1').replace('March 1', 'March 18')
    [made] = official.run(tmp_path)['cards']
    assert official.run(tmp_path, day=1)['cards'] == []  # made once
    [path] = cards(tmp_path)
    assert str(path.parent) == made
    card = json.loads(path.read_text())
    # The fields and limits of Content and readRequest in the approval page's cards.ts.
    assert set(card) == {'type', 'line', 'title', 'details', 'words', 'target', 'cost', 'if_no', 'evidence', 'rule', 'started_at',
                         'why', 'input'}
    assert (card['type'], card['rule'], card['cost'], card['input'], card['words'], card['why']) == (
        'exception', 'next-business-day', 0, {}, None, None)
    assert card['evidence'] == [{'label': 'The official page', 'url': HOST + 'rules-lingcod'}]
    assert 'Lingcod' in card['title'] and 'North Bay, South Bay' in card['target'] and 'Halibut' not in json.dumps(card)
    assert 'BEFORE: Updated March [1,] 2027. Lingcod is open [<April] 1>.\nNOW: Updated March [18,] 2027. Lingcod is open [<May] 1>.' in card['details']
    assert NOT_CONFIRMED in card['if_no'] and 'March 18, 2027' in card['details']
    html = (path.parent / 'card.html').read_text()
    assert '<del>&lt;April</del> 1&gt;.' in html and '<ins>&lt;May</ins> 1&gt;.' in html and '<April' not in html
    for words in (HOST + 'rules-lingcod', 'March 18, 2027', 'North Bay, South Bay', NOT_CONFIRMED, 'width=device-width'):
        assert words in html, words


def test_a_page_that_changes_again_keeps_one_card_with_the_newest_text(tmp_path):
    official = Official(OLD)
    official.run(tmp_path)
    for day, month in enumerate(('May', 'June')):
        official.text = OLD.replace('April', month)
        assert len(official.run(tmp_path, day)['cards']) == 1
    [path] = cards(tmp_path)
    card, html = json.loads(path.read_text()), (path.parent / 'card.html').read_text()
    assert '[<June]' in card['details'] and 'May' not in card['details'] + html and 'changed again' in card['why']
    # A day on which a region could not be read closes nothing; a page that is the approved one again does.
    official.text, official.unread = OLD, ['south-bay']
    official.run(tmp_path, 2)
    assert cards(tmp_path) == [path]
    official.unread = []
    official.run(tmp_path, 3)
    assert cards(tmp_path) == []


@pytest.mark.parametrize('areas', [(('north-bay', 'south-bay'),), (('north-bay',), ('south-bay',))])
def test_two_regions_that_read_two_versions_on_one_day_get_the_newest(tmp_path, areas):
    official = Official(OLD)
    official.run(tmp_path, areas=areas)
    for n in range(4):  # whichever of the two fingerprints is the higher one
        official.text = OLD.replace('April', f'May {n}')
        official.run(tmp_path, areas=areas)
        official.earlier, official.text = {'north-bay': official.text}, OLD.replace('April', f'June {n}')
        official.run(tmp_path, areas=areas)
        [path] = cards(tmp_path)
        card = json.loads(path.read_text())
        assert f'June {n}' in card['details'].replace('[<', '').replace(']', '') and 'North Bay, South Bay' in card['target']
        official.earlier = {}


def test_a_card_says_so_when_there_is_no_old_text_and_stays_inside_the_limits(tmp_path):
    official = Official(OLD)
    official.text = 'A new sentence about lingcod. ' * 900
    official.run(tmp_path)
    [path] = cards(tmp_path)
    card = json.loads(path.read_text())
    assert 'no copy of the page as it was approved' in card['details']
    assert 'no copy of the page as it was approved' in (path.parent / 'card.html').read_text()
    for field, longest in (('line', 40), ('title', 140), ('details', 4000), ('target', 200), ('if_no', 500)):
        assert 0 < len(card[field]) <= longest, field
