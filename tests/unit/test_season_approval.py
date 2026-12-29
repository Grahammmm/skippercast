"""K-15: two names on a changed page, Graham's yes on a changed meaning, and one card for each changed page.

Made-up pages only. ``cycle()`` is also what tests/test_season_not_confirmed.mjs gives the trip check, through the
committed fixture, so the approval made here is the one that turns a species back to "reviewed" there.
"""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
from html import unescape
import json
from pathlib import Path
import re
import shutil

import pytest

from scripts import rules_triage
from scripts.rules_triage import every_page, pages_used, triage
from skippercast.pipeline import rules_card
from skippercast.pipeline.parsers import page_watch
from skippercast.pipeline.regulation_review import approved_registry, jurisdiction_files
from skippercast.pipeline.regulations import content_hash, legal_content, regulatory_snapshot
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
    """``pages`` may hold more than the rules name; the jurisdiction watches what they name."""
    rules = rules or registry()
    seen = packet({i: body for i, body in pages.items() if i in rules['sources']})
    jurisdiction = {**JURISDICTION, 'required_source_ids': [i for i in JURISDICTION['required_source_ids'] if i in rules['sources']],
                    'watches': {i: {'url': spec['url'], 'name': spec['name'], 'keywords': ['rules']} for i, spec in rules['sources'].items()}}
    return approved_registry(rules, jurisdiction, seen, decision(rules, seen, **words), NOW, before=before or registry())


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
    approve(rules=rules, pages=PAGES, rules_lingcod=READ)  # better wording of the same rule, and two people say so


def signed(rules):
    """The same rules as an approved registry."""
    return {**rules, 'approved_rules_content_sha256': content_hash(rules)}


def test_the_answer_comes_from_the_page_that_changed_and_not_from_a_shared_one():
    rules = registry()
    rules['species']['lingcod']['windows'][0]['start'] = '2027-05-01'
    # The booklet is the lingcod's page too. It did not change, so a yes on it says nothing about the page that did.
    with pytest.raises(ValueError, match='Lingcod: .*rules-lingcod'):
        approve(rules=rules, rules_lingcod=READ, rules_book={**READ, **YES})
    approve(rules=rules, rules_lingcod={**READ, **YES})
    both = {**CHANGED, 'rules-book': page('General rules, second printing.')}
    approve(rules=rules, pages=both, rules_lingcod=READ, rules_book={**READ, **YES})  # both changed: one of them says it
    # The changed page is put on hold: nobody has said what it means, so the booklet cannot answer for it either.
    with pytest.raises(ValueError, match='Lingcod: .*rules-lingcod'):
        approve(rules=rules, rules_lingcod={'decision': 'hold'}, rules_book={**READ, **YES})


def test_a_page_that_the_rule_no_longer_cites_cannot_answer_for_it():
    rules = registry()
    rules['species']['lingcod'].update(bag='1 a day', source_ids=['rules-book', 'rules-halibut'])
    with pytest.raises(ValueError, match='Lingcod: .*rules-halibut'):
        approve(rules=rules, pages=PAGES, rules_lingcod={**READ, **YES})
    approve(rules=rules, pages=PAGES, rules_halibut={**READ, **YES})
    # When the page it left is the one that changed, that page has to say so.
    with pytest.raises(ValueError, match='Lingcod: .*rules-lingcod'):
        approve(rules=rules, rules_lingcod=READ, rules_halibut={**READ, **YES})
    approve(rules=rules, rules_lingcod={**READ, **YES})
    # A species that is taken out cites nothing now, so its last pages answer.
    fewer = registry()
    del fewer['species']['lingcod']
    with pytest.raises(ValueError, match='Lingcod'):
        approve(rules=fewer, pages=PAGES, rules_halibut={**READ, **YES})
    approve(rules=fewer, pages=PAGES, rules_lingcod={**READ, **YES})


def whole():
    """An approved registry with every kind of legal content."""
    rules = registry()
    rules['species']['lingcod']['methods']['rod']['note'] = 'Use 2 hooks.'
    rules['species']['halibut']['windows'][0]['restriction'] = 'Boats only.'
    rules['common_notes'] = ['No more than 20 finfish a day.']
    rules['area_notices'] = [{'id': 'cove', 'name': 'Cove', 'note': 'Closed inside 300 feet.', 'source_ids': ['rules-halibut']}]
    return signed(rules)


NEXT_BOOK = {**PAGES, 'rules-book': page('General rules, second printing.')}
NEXT_HALIBUT = {**PAGES, 'rules-halibut': page('Halibut is open the whole year.')}


@pytest.mark.parametrize('named, change, pages, source', [
    ('Ling', lambda r: r['species']['lingcod'].update(name='Ling'), CHANGED, 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod'].update(sublimit='Shared with cabezon.'), CHANGED, 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod']['source_ids'].append('rules-halibut'), CHANGED, 'rules_lingcod'),
    ('Cove', lambda r: r['area_notices'][0].update(note='Closed inside the buoys.'), NEXT_HALIBUT, 'rules_halibut'),
    ('Cove', lambda r: r['area_notices'].clear(), NEXT_HALIBUT, 'rules_halibut'),
    ('common_notes', lambda r: r['common_notes'].append('A new note.'), NEXT_BOOK, 'rules_book'),
])
def test_all_legal_content_counts_when_its_page_changed(named, change, pages, source):
    rules = whole()
    change(rules)
    with pytest.raises(ValueError, match=named + ': '):
        approve(rules=rules, before=whole(), pages=pages, **{source: READ})
    approve(rules=rules, before=whole(), pages=pages, **{source: {**READ, **YES}})


@pytest.mark.parametrize('named, change, source', [
    ('Lingcod', lambda r: r['species']['lingcod']['methods']['rod'].update(note='Use 3 hooks.'), 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod']['methods']['rod'].update(note='Use three hooks.'), 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod'].update(details=['Carry two descending devices.']), 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod'].update(details=[]), 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod'].update(season='Opens 2027-02-01'), 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod'].update(bag='2 a day until May'), 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod']['source_ids'].append('rules-halibut'), 'rules_halibut'),
    ('Halibut', lambda r: r['species']['halibut']['windows'][0].update(restriction='Shore only.'), 'rules_halibut'),
    ('Cove', lambda r: r['area_notices'][0].update(note='Closed inside 100 feet.'), 'rules_halibut'),
    ('Cove', lambda r: r['area_notices'][0].update(source_ids=['rules-lingcod']), 'rules_lingcod'),
    ('Cove', lambda r: r['area_notices'].clear(), 'rules_halibut'),
    ('common_notes', lambda r: r.update(common_notes=['No more than 10 finfish a day.']), 'rules_book'),
    ('reviewed_regions', lambda r: r['reviewed_regions'].append({'id': 'east-bay'}), 'rules_book'),
])
def test_a_number_or_a_page_that_moves_needs_the_yes_without_a_changed_page_too(named, change, source):
    rules = whole()
    change(rules)
    with pytest.raises(ValueError, match=named + ': '):
        approve(rules=rules, before=whole(), pages=PAGES)
    approve(rules=rules, before=whole(), pages=PAGES, **{source: {**READ, **YES}})


def test_better_wording_of_every_text_passes_with_two_names_when_no_page_changed():
    rules = whole()
    rules['species']['lingcod'].update(name='Ling cod', bag='2 each day', methods={'rod': {'note': 'No more than two hooks.'}})
    rules['area_notices'][0].update(name='The cove', note='300 feet around it are closed.')
    rules['common_notes'] = ['At most 20 finfish each day.']
    rules['valid_through'] = '2028-03-31'  # how long the approval holds is no rule
    rules['sources']['rules-book']['name'] = 'The booklet'
    approve(rules=rules, before=whole(), pages=PAGES, rules_lingcod=READ, rules_halibut=READ, rules_book=READ)
    with pytest.raises(ValueError, match='The cove: '):  # each text by a page of its own
        approve(rules=rules, before=whole(), pages=PAGES, rules_lingcod=READ, rules_book=READ)


@pytest.mark.parametrize('named, change, source', [
    ('Lingcod', lambda r: r['species']['lingcod'].update(details=['Keep a descending device ready.']), 'rules_lingcod'),
    ('Lingcod', lambda r: r['species']['lingcod'].update(details=['carry a descending device.']), 'rules_book'),
    ('Ling cod', lambda r: r['species']['lingcod'].update(name='Ling cod'), 'rules_lingcod'),
    ('Halibut', lambda r: r['species']['halibut'].update(bag='2 allowed, none with a net'), 'rules_halibut'),
    ('Cove', lambda r: r['area_notices'][0].update(note='Open inside 300 feet.'), 'rules_halibut'),
    ('common_notes', lambda r: r.update(common_notes=['At least 20 finfish a day.']), 'rules_lingcod'),
    ('The booklet', lambda r: r['sources']['rules-book'].update(name='The booklet'), 'rules_book'),
])
def test_no_difference_passes_unanswered_when_no_page_changed(named, change, source):
    rules = whole()
    change(rules)
    refused = lambda message: pytest.raises(ValueError, match=message)
    with refused(named + ': .*"same meaning" with two names .*"meaning changed"'):
        approve(rules=rules, before=whole(), pages=PAGES)
    for words, message in (({'read_by': None}, 'who read it'), ({'checked_by': ' reader ONE'}, 'same name'),
                           ({'page_date': None}, "page's own date")):  # asked as of a changed page
        with refused(message):
            approve(rules=rules, before=whole(), pages=PAGES, **{source: {**READ, **words}})
    if named == 'Lingcod':  # a page of another rule answers nothing
        with refused('Lingcod: '):
            approve(rules=rules, before=whole(), pages=PAGES, rules_halibut={**READ, **YES})
    approve(rules=rules, before=whole(), pages=PAGES, **{source: READ})
    approve(rules=rules, before=whole(), pages=PAGES, **{source: {**READ, **YES}})


@pytest.mark.parametrize('was, now', [
    ('open april 1', 'open may 1'), ('OPEN APRIL 1', 'OPEN MAY 1'), ('a dozen hooks', 'a score of hooks'), ('one dozen hooks', 'two dozen hooks'),
    ('a couple of rods', 'a single rod'), ('a pair of hooks', 'a dozen hooks'), ('a single hook', 'a double hook'),
    ('the first of the month', 'the second of the month'), ('the Twenty-First day', 'the twenty-second day'), ('the thirtieth day', 'the thirty-first day'),
    ('ONE hook', 'two hooks'),
])
def test_another_number_or_month_is_never_the_same_meaning(was, now):
    before, rules = registry(), registry()
    before['species']['lingcod']['bag'], rules['species']['lingcod']['bag'] = was, now
    with pytest.raises(ValueError, match='Lingcod: bag .*meaning changed is not same meaning'):
        approve(rules=rules, before=signed(before), pages=PAGES, rules_lingcod=READ)
    approve(rules=rules, before=signed(before), pages=PAGES, rules_lingcod={**READ, **YES})


def test_a_number_written_another_way_is_the_same_number():
    before, rules = registry(), registry()
    before['species']['lingcod']['bag'] = 'A dozen from the twenty-first of April, Two hooks'
    rules['species']['lingcod']['bag'] = '12 from the 21st of APR, a pair of hooks'
    approve(rules=rules, before=signed(before), pages=PAGES, rules_lingcod=READ)


def test_a_one_is_not_a_yes():
    before, rules = registry(), registry()
    before['species']['lingcod']['combined'], rules['species']['lingcod']['combined'] = True, 1
    assert content_hash(before) != content_hash(rules)
    with pytest.raises(ValueError, match='Lingcod: combined'):
        approve(rules=rules, before=signed(before), pages=PAGES)


GEAR = page('Gear rules.')


def with_gear(cited=True):
    """The approved rules when the lingcod had a page more."""
    rules = registry()
    rules['sources']['rules-gear'] = {'name': 'Gear page', 'url': HOST + 'rules-gear', 'normalization': 'text-and-links-v4',
                                      'approved_content_sha256': page_watch(GEAR, ['rules'])['content_sha256']}
    if cited:
        rules['species']['lingcod']['source_ids'].append('rules-gear')
    return signed(rules)


NEXT_ONES = {'rules-new-' + name: page(f'New {name} rules.') for name in ('book', 'lingcod', 'halibut')}


def all_replaced():
    rules = registry()
    rules['sources'] = {i.replace('rules-', 'rules-new-'): {**spec, 'url': HOST + i.replace('rules-', 'rules-new-')}
                        for i, spec in rules['sources'].items()}
    for rule in rules['species'].values():
        rule['source_ids'] = [i.replace('rules-', 'rules-new-') for i in rule['source_ids']]
    return rules


def without_lingcod():
    rules = registry()
    del rules['species']['lingcod'], rules['sources']['rules-lingcod']
    return rules


ANSWER = {**READ, **YES}


@pytest.mark.parametrize('before, rules, too_little, enough', [
    (with_gear, registry, {'rules_halibut': ANSWER}, {'rules_lingcod': ANSWER}),
    (with_gear, registry, {'rules_book': READ, 'rules_lingcod': READ}, {'rules_book': ANSWER}),
    (lambda: with_gear(False), registry, {'rules_halibut': READ}, {'rules_halibut': ANSWER}),  # no rule cited it
    (registry, with_gear, {'rules_gear': READ, 'rules_lingcod': ANSWER}, {'rules_gear': ANSWER}),
    (registry, without_lingcod, {'rules_book': READ, 'rules_halibut': READ}, {'rules_halibut': ANSWER, 'rules_book': ANSWER}),
    (registry, all_replaced, {'rules_new_book': ANSWER, 'rules_new_lingcod': ANSWER, 'rules_new_halibut': READ},
     {'rules_new_book': ANSWER, 'rules_new_lingcod': ANSWER, 'rules_new_halibut': ANSWER}),
], ids=['removed', 'removed, shared page answers', 'removed, cited by none', 'added', 'removed with its species', 'all replaced'])
def test_a_page_that_comes_or_goes_can_always_be_approved_rightly(before, rules, too_little, enough):
    pages = {**PAGES, **NEXT_ONES, 'rules-gear': GEAR}
    for words in ({}, too_little):
        with pytest.raises(ValueError):
            approve(rules=rules(), before=signed(before()), pages=pages, **words)
    result = approve(rules=rules(), before=signed(before()), pages=pages, **enough)
    assert result['review_required'] == []


def test_one_page_replaced_by_another_is_answered_on_the_new_one():
    rules = registry()
    rules['sources']['rules-gear'] = {**rules['sources'].pop('rules-lingcod'), 'url': HOST + 'rules-gear'}
    rules['species']['lingcod']['source_ids'] = ['rules-book', 'rules-gear']
    pages = {**PAGES, 'rules-gear': GEAR}
    with pytest.raises(ValueError, match='rules-gear'):
        approve(rules=rules, pages=pages, rules_gear=READ, rules_book=ANSWER)
    approve(rules=rules, pages=pages, rules_gear=ANSWER)


def test_the_message_about_a_removed_page_names_the_pages_of_its_rules():
    """Any page may answer for it; the best ones are those that its rules cite now."""
    with pytest.raises(ValueError, match='Gear page: .* for rules-book or rules-lingcod, with'):
        approve(before=with_gear(), pages=PAGES)


def test_what_is_compared_is_what_the_content_hash_covers():
    """Whatever is legal content is compared, the period of the approval apart."""
    for key, value in legal_content(whole()).items():
        if key in ('valid_from', 'valid_through', 'jurisdiction_id', 'authority_hosts', 'timezone', 'sources', 'species'):
            continue  # the period; bound to the jurisdiction; tested above; read by the snapshot
        rules = whole()
        rules[key] = [*(value or []), {'id': 'x', 'name': 'Added', 'source_ids': ['rules-book']}]
        assert content_hash(rules) != content_hash(whole())
        with pytest.raises(ValueError, match='changed in the rules'):
            approve(rules=rules, before=whole(), pages=PAGES)
        with pytest.raises(ValueError, match='changed in the rules'):  # a line that comes is more than wording
            approve(rules=rules, before=whole(), pages=PAGES, rules_book=READ)


def test_the_comparison_needs_the_rules_as_last_approved():
    rules, seen = registry(), packet(PAGES)
    rules['species']['lingcod']['bag'] = '9 a day'
    with pytest.raises(TypeError, match='before'):
        approved_registry(rules, JURISDICTION, seen, decision(rules, seen), NOW)
    with pytest.raises(ValueError, match='not an approved registry'):
        approve(rules=rules, before=rules, pages=PAGES)
    # A second run on the file that the first one wrote still compares with the last approval.
    first = approve(rules_lingcod=READ)
    with pytest.raises(ValueError, match='who read it'):
        approve(rules=first)


def test_decisions_made_before_this_are_kept_and_cannot_be_applied():
    # The two-name rule reached main on 2026-12-26; records dated after that carry the new fields.
    old = [json.loads(p.read_text()) for p in (ROOT / 'jurisdictions/reviews').glob('2026-*.json') if p.name < '2026-12-27']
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
        self.approved, self.spoil = {}, {}  # another approved text for an area; what is wrong with a region's receipt
        self.elsewhere = []  # the regions that do not use the page, as the registry has it now

    def fetch(self, watch, source_id, folder, now):
        (folder / 'rules-lingcod.txt').write_text(self.text)
        return hashlib.sha256(self.text.encode()).hexdigest()

    def receipt(self, region, now):
        if region in self.unread:
            raise OSError('offline')
        text, read = self.earlier.get(region, self.text), now - timedelta(hours=region in self.earlier)
        digest = hashlib.sha256(text.encode()).hexdigest()
        made = {'checked_at': now.isoformat(), 'areas': {},
                'checks': {'rules-lingcod': {'status': 'unchanged' if text == self.old else 'changed', 'content_sha256': digest,
                                             'data_retrieved_at': read.isoformat()}},
                'species': {'lingcod': {'name': 'Lingcod', 'required_sources': ['rules-lingcod']},
                            'halibut': {'name': 'Halibut', 'required_sources': ['rules-halibut']}}}
        self.spoil.get(region, lambda receipt, now: None)(made, now)
        return made

    def run(self, archive, day=0, areas=(('north-bay', 'south-bay'),), said=True):
        rules = registry()
        rules['sources'] = {'rules-lingcod': {**rules['sources']['rules-lingcod'],
                                              'approved_content_sha256': hashlib.sha256(self.old.encode()).hexdigest()}}
        # One area with both regions, or two areas that each approved the page for a region of their own.
        found = [(f'test-coast-{n}', JURISDICTION, {**deepcopy(rules), 'jurisdiction_id': f'test-coast-{n}', 'reviewed_regions': [{'id': r} for r in area]})
                 for n, area in enumerate(areas)]
        for n, text in self.approved.items():
            found[n][2]['sources']['rules-lingcod']['approved_content_sha256'] = hashlib.sha256(text.encode()).hexdigest()
        result = triage(found, archive, NOW + timedelta(days=day), self.receipt, self.fetch, pause=lambda seconds: None,
                        uses=lambda *known: set() if known[-1] in self.elsewhere else every_page(*known))
        if said:
            rules_card.mark_reported(archive, result['unused_cards'])
        return result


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
    # What was cut is said in the last line, and the page of the card has all of it.
    assert len(card['details']) > 3900 and card['details'].splitlines()[-1] == "This text is cut here. The card's page has the whole text."
    assert official.text.strip() in (path.parent / 'card.html').read_text()


ONE_AREA, TWO_AREAS = (('north-bay', 'south-bay'),), (('north-bay',), ('south-bay',))


def check(**values):
    return lambda receipt, now: receipt['checks']['rules-lingcod'].update(values)


@pytest.mark.parametrize('areas', [ONE_AREA, TWO_AREAS])
@pytest.mark.parametrize('region', ['north-bay', 'south-bay'])
@pytest.mark.parametrize('spoil', [
    lambda receipt, now: receipt.update(checked_at=(now - timedelta(hours=25)).isoformat()),
    lambda receipt, now: receipt.update(checked_at=(now + timedelta(hours=2)).isoformat()),
    lambda receipt, now: receipt.pop('checked_at'),
    lambda receipt, now: receipt['checks'].clear(),
    lambda receipt, now: receipt['checks']['rules-lingcod'].update(data_retrieved_at=(now - timedelta(hours=25)).isoformat()),
    check(data_retrieved_at=None), check(status='unavailable'), check(status='unreviewed'), check(status='normalization-mismatch'),
    check(status='fine'), check(content_sha256='0' * 64),
], ids=['old receipt', 'receipt of tomorrow', 'no time', 'no check', 'page read yesterday', 'never read', 'failed', 'unreviewed', 'other normalizer', 'unknown word', 'another text'])
def test_a_card_stays_until_every_region_that_uses_the_page_has_read_it_as_approved(tmp_path, areas, region, spoil):
    official = Official(OLD)
    official.text = OLD.replace('April', 'May')
    official.run(tmp_path, areas=areas)
    [path] = cards(tmp_path)
    official.text, official.spoil = OLD, {region: spoil}
    official.run(tmp_path, 1, areas)
    assert cards(tmp_path) == [path]
    official.spoil = {}
    official.run(tmp_path, 2, areas)
    assert cards(tmp_path) == []


OUT_OF_SCOPE = check(status='out-of-scope', content_sha256=None, data_retrieved_at=None)


def test_only_todays_registry_says_that_a_region_does_not_use_the_page(tmp_path):
    official = Official(OLD)
    official.text = OLD.replace('April', 'May')
    official.run(tmp_path)
    [path] = cards(tmp_path)
    # The north bay uses the page now. Its last receipt was made before that.
    official.text, official.spoil = OLD, {'north-bay': OUT_OF_SCOPE}
    official.run(tmp_path, 1)
    assert cards(tmp_path) == [path]
    official.elsewhere = ['north-bay']
    official.run(tmp_path, 2)
    assert cards(tmp_path) == []


def test_the_pages_a_region_uses_are_worked_out_as_the_daily_job_does_it():
    uses = pages_used(ROOT)
    jurisdiction, rules, _ = jurisdiction_files('california-central', ROOT)
    here = uses(jurisdiction, rules, 'morro-bay')
    assert set(jurisdiction['required_source_ids']) < here < set(rules['sources'])
    del rules['area_notices'][:]
    with pytest.raises(ValueError):
        uses(jurisdiction, rules, 'morro-bay')


def test_the_daily_run_works_the_pages_out(tmp_path, monkeypatch):
    asked = {}
    monkeypatch.setattr(rules_triage, 'triage', lambda *args, **kwargs: asked.update(kwargs) or {'problems': []})
    assert rules_triage.main(['--archive', str(tmp_path), '--root', str(ROOT)]) == 0
    jurisdiction, rules, _ = jurisdiction_files('california-central', ROOT)
    assert asked['uses'](jurisdiction, rules, 'morro-bay') == pages_used(ROOT)(jurisdiction, rules, 'morro-bay') < set(rules['sources'])


def test_a_region_whose_pages_cannot_be_worked_out_uses_all_of_them(tmp_path):
    official = Official(OLD)
    official.spoil = {'north-bay': OUT_OF_SCOPE}
    official.text = OLD.replace('April', 'May')
    official.run(tmp_path)
    official.text = OLD

    def uses(jurisdiction, rules, region):
        raise ValueError('no such region')
    rules = {**registry(), 'reviewed_regions': [{'id': 'north-bay'}, {'id': 'south-bay'}]}
    rules['sources'] = {'rules-lingcod': {**rules['sources']['rules-lingcod'], 'approved_content_sha256': hashlib.sha256(OLD.encode()).hexdigest()}}
    result = triage([('test-coast-0', JURISDICTION, rules)], tmp_path, NOW, official.receipt, official.fetch, pause=lambda seconds: None, uses=uses)
    assert len(cards(tmp_path)) == 1 and result['unused_cards'] == {}
    assert result['problems'] == [f'{region}: its pages could not be worked out (ValueError), so all of them count' for region in ('north-bay', 'south-bay')]


def read_at(moment, text):
    return check(data_retrieved_at=moment, content_sha256=hashlib.sha256(text.encode()).hexdigest(), status='unchanged' if text == OLD else 'changed')


@pytest.mark.parametrize('areas', [ONE_AREA, TWO_AREAS])
@pytest.mark.parametrize('swap', [False, True])
def test_the_newest_reading_is_found_whatever_its_offset(tmp_path, areas, swap):
    may, june = OLD.replace('April', 'May'), OLD.replace('April', 'June')
    official = Official(OLD)
    for text in (OLD, may, june):  # each has its copy
        official.text = text
        official.run(tmp_path, areas=areas)
    first, second = ('2027-03-20T12:00:00+00:00', may), ('2027-03-20T08:00:00-07:00', june)  # three hours later
    if swap:
        first, second = second, first
    official.spoil = {'north-bay': read_at(*first), 'south-bay': read_at(*second)}
    official.run(tmp_path, areas=areas)
    [path] = cards(tmp_path)
    assert '[<June]' in json.loads(path.read_text())['details']


@pytest.mark.parametrize('areas', [ONE_AREA, TWO_AREAS])
def test_a_later_reading_of_the_approved_text_is_said(tmp_path, areas):
    may, words = OLD.replace('April', 'May'), 'A later reading by another region found the approved text: South Bay on March 20, 2027 at 8:00 AM Pacific time.'
    official = Official(OLD)
    official.text = may
    official.spoil = {'north-bay': read_at('2027-03-20T12:00:00+00:00', may), 'south-bay': read_at('2027-03-20T08:00:00-07:00', OLD)}
    official.run(tmp_path, areas=areas)
    [path] = cards(tmp_path)
    for shown in (json.loads(path.read_text())['details'], (path.parent / 'card.html').read_text()):
        assert words in shown and 'May' in shown
    official.spoil['south-bay'] = read_at('2027-03-20T04:00:00-07:00', OLD)  # an hour before
    official.run(tmp_path, areas=areas)
    assert 'later reading' not in path.read_text() + (path.parent / 'card.html').read_text()


def test_the_text_on_the_card_is_not_called_a_later_reading_of_itself(tmp_path):
    """One area approved the new text already: what the other one has to look at is that same text."""
    may = OLD.replace('April', 'May')
    official = Official(OLD)
    official.text, official.approved = may, {1: may}
    official.spoil = {'north-bay': check(data_retrieved_at='2027-03-20T12:00:00+00:00'),
                      'south-bay': check(data_retrieved_at='2027-03-20T15:00:00+00:00', status='unchanged')}
    official.run(tmp_path, areas=TWO_AREAS)
    [path] = cards(tmp_path)
    assert 'May' in path.read_text() and 'later reading' not in path.read_text()


NOBODY = 'No rule of any region uses this page any more. Nothing waits for an answer.'


@pytest.mark.parametrize('areas', [ONE_AREA, TWO_AREAS])
def test_a_card_whose_page_nobody_uses_says_so_is_reported_once_and_goes_after_30_days(tmp_path, areas):
    official = Official(OLD)
    official.run(tmp_path, areas=areas)
    official.text = OLD.replace('April', 'May')
    assert official.run(tmp_path, areas=areas)['unused_cards'] == {}
    [path] = cards(tmp_path)
    was = json.loads(path.read_text())
    official.elsewhere = ['north-bay']
    assert official.run(tmp_path, 1, areas)['unused_cards'] == {} and json.loads(path.read_text())['title'] == was['title']  # one still does
    official.elsewhere = ['north-bay', 'south-bay']
    assert official.run(tmp_path, 1, areas)['unused_cards'] == {HOST + 'rules-lingcod': (NOW + timedelta(days=1)).isoformat()}
    card, html = json.loads(path.read_text()), (path.parent / 'card.html').read_text()
    assert card['details'].splitlines()[0] == NOBODY and html.split('<main>')[1].startswith(f'<p><strong>{NOBODY}</strong></p>')
    assert '[<May]' in card['details'] and card['title'] == 'No answer needed: Lingcod' and card['if_no'] == 'Nothing changes.'
    assert not any(words in json.dumps(card) + html for words in ('Until you answer', 'Season NOT CONFIRMED', 'Confirm the changed'))
    for day in (2, 30):
        assert official.run(tmp_path, day, areas)['unused_cards'] == {} and json.loads(path.read_text()) == card
    official.run(tmp_path, 31, areas)
    assert cards(tmp_path) == [] and not path.parent.exists()


def test_an_old_reading_of_a_region_that_uses_the_page_no_more_keeps_no_card(tmp_path):
    official = Official(OLD)
    official.text = OLD.replace('April', 'May')
    official.run(tmp_path)
    assert len(cards(tmp_path)) == 1
    # The north bay stops using it, and its receipt goes on saying that it changed. The south bay reads the approved text.
    official.elsewhere, official.earlier, official.text = ['north-bay'], {'north-bay': official.text}, OLD
    result = official.run(tmp_path, 1)
    assert cards(tmp_path) == [] and result['changed'] == 0


@pytest.mark.parametrize('silent', ['unread', 'out of scope'])
def test_a_first_card_that_was_never_finished_does_not_stay(tmp_path, monkeypatch, silent):
    for step in range(20):
        archive, official = tmp_path / str(step), Official(OLD)
        official.text = may = OLD.replace('April', 'May')
        with monkeypatch.context() as patched:
            stop_at(patched, step)
            try:
                official.run(archive)
                break
            except Stopped:
                pass
        official.unread = ['north-bay', 'south-bay'] if silent == 'unread' else []
        official.spoil = {} if silent == 'unread' else {'north-bay': OUT_OF_SCOPE, 'south-bay': OUT_OF_SCOPE}
        official.run(archive, 1)
        assert list((archive / 'cards').glob('*')) == [], step
        official.unread, official.spoil, official.text = [], {}, may
        official.run(archive, 2)
        assert len(cards(archive)) == 1, step
    assert step >= 3


def test_the_report_of_an_unused_card_is_made_again_when_the_run_stopped_before_it_was_out(tmp_path, monkeypatch, capsys):
    official = Official(OLD)
    official.text = OLD.replace('April', 'May')
    official.run(tmp_path)
    official.elsewhere = ['north-bay', 'south-bay']
    page = {HOST + 'rules-lingcod': (NOW + timedelta(days=1)).isoformat()}
    assert official.run(tmp_path, 1, said=False)['unused_cards'] == page  # stopped after the card was marked
    for day in (2, 40):  # however late the next run comes
        assert official.run(tmp_path, day, said=False)['unused_cards'] == page
    monkeypatch.setattr(rules_triage, 'triage', lambda *args, **kwargs: {'problems': [], 'unused_cards': page})
    assert rules_triage.main(['--archive', str(tmp_path), '--root', str(ROOT)]) == 0
    assert list(page)[0] in capsys.readouterr().out
    monkeypatch.undo()
    assert official.run(tmp_path, 41, said=False)['unused_cards'] == {} and cards(tmp_path) == []


def test_a_late_report_marks_only_the_time_it_names(tmp_path):
    official = Official(OLD)
    official.text = OLD.replace('April', 'May')
    official.run(tmp_path)
    both = ['north-bay', 'south-bay']
    official.elsewhere = both
    first = official.run(tmp_path, 1, said=False)['unused_cards']
    official.elsewhere = []
    official.run(tmp_path, 2)
    official.elsewhere = both
    second = official.run(tmp_path, 3, said=False)['unused_cards']
    rules_card.mark_reported(tmp_path, first)  # the first run prints only now
    assert official.run(tmp_path, 4, said=False)['unused_cards'] == second != first
    shutil.rmtree(tmp_path / 'cards')
    rules_card.mark_reported(tmp_path, second)  # the card is gone


@pytest.mark.parametrize('lost', [('reported',), ('reported', 'unused_since', 'notes', 'found_at')])
@pytest.mark.parametrize('used', [False, True])
def test_a_card_of_an_older_form_does_not_stop_the_run(tmp_path, lost, used):
    official = Official(OLD)
    official.text = OLD.replace('April', 'May')
    official.run(tmp_path)
    [path] = cards(tmp_path)
    record = path.with_name('about.json')
    record.write_text(json.dumps({**{k: v for k, v in json.loads(record.read_text()).items() if k not in lost}, 'several': True}))
    official.unread, official.elsewhere = ['north-bay', 'south-bay'], [] if used else ['north-bay', 'south-bay']
    assert list(official.run(tmp_path, 1)['unused_cards']) == ([] if used else [HOST + 'rules-lingcod'])
    assert cards(tmp_path) == [path]


def test_a_page_that_is_used_again_has_an_open_card_again(tmp_path):
    official = Official(OLD)
    official.text = OLD.replace('April', 'May')
    official.run(tmp_path)
    [path] = cards(tmp_path)
    right = [(path.parent / name).read_text() for name in ('card.html', 'card.json')]
    official.elsewhere = ['north-bay', 'south-bay']
    official.run(tmp_path, 1)
    official.elsewhere = ['south-bay']
    official.spoil = {'north-bay': OUT_OF_SCOPE, 'south-bay': OUT_OF_SCOPE}  # it is used again and nobody has read it yet
    official.run(tmp_path, 2)
    assert [(path.parent / name).read_text() for name in ('card.html', 'card.json')] == right
    official.text, official.spoil = OLD, {}
    official.run(tmp_path, 3)
    assert cards(tmp_path) == []


@pytest.mark.parametrize('region', ['north-bay', 'south-bay'])
def test_a_failed_check_is_reported_when_another_region_read_the_page(tmp_path, region):
    official = Official(OLD)
    official.spoil = {region: check(status='unavailable')}
    assert official.run(tmp_path)['problems'] == ['test-coast-0:rules-lingcod: unavailable']


class Stopped(Exception):
    pass


def stop_at(monkeypatch, step):
    """The run stops at the ``step``-th change it makes to a card's folder; a file it was writing is left half written."""
    left = [step]

    def stopping(real, half=False):
        def change(path, *args, **kwargs):
            if 'cards' in Path(path).parts:
                if not left[0]:
                    if half:
                        Path(path).write_bytes(b'half')
                    left[0] = -1
                    raise Stopped
                left[0] -= 1
            return real(path, *args, **kwargs)
        return change
    monkeypatch.setattr(Path, 'write_text', stopping(Path.write_text, half=True))
    for name in ('replace', 'unlink', 'mkdir', 'rename'):
        monkeypatch.setattr(Path, name, stopping(getattr(Path, name)))
    monkeypatch.setattr(rules_card, 'atomic_json', stopping(rules_card.atomic_json))
    real = shutil.rmtree

    def files_go_one_by_one(folder, *args, **kwargs):
        for file in sorted(Path(folder).iterdir(), reverse=True) if 'cards' in Path(folder).parts else []:
            file.unlink()
        real(folder, *args, **kwargs)
    monkeypatch.setattr(rules_card.shutil, 'rmtree', files_go_one_by_one)


@pytest.mark.parametrize('then', ['May', 'April'])  # the page changes again; the page is the approved one again
def test_a_run_that_stops_anywhere_leaves_no_wrong_or_missing_card(tmp_path, monkeypatch, then):
    """The card of A is there. A run stops somewhere, and the page goes back to A before the next one."""
    a, stops = OLD.replace('April', 'June'), 0
    for step in range(40):
        archive, official = tmp_path / str(step), Official(OLD)
        official.run(archive)
        official.text = a
        official.run(archive)
        [folder] = [p.parent for p in cards(archive)]
        right = [(folder / name).read_text() for name in ('card.html', 'card.json')]
        official.text = OLD.replace('April', then)
        with monkeypatch.context() as patched:
            stop_at(patched, step)
            try:
                official.run(archive)
            except Stopped:
                stops += 1
            else:
                break
        official.text = a
        official.run(archive)
        assert [(folder / name).read_text() for name in ('card.html', 'card.json')] == right, step
        assert json.loads((folder / 'about.json').read_text())['content_sha256'] == hashlib.sha256(a.encode()).hexdigest()
        assert official.run(archive)['cards'] == []
    assert stops >= 3


def day_with(official, text):
    """What a run finds: a month in the text of the page, or a registry in which nobody uses the page."""
    official.elsewhere = ['north-bay', 'south-bay'] if text == 'unused' else []
    if text != 'unused':
        official.text = OLD.replace('April', text)


@pytest.mark.parametrize('renewed', [False, True])
@pytest.mark.parametrize('first, second', [(a, b) for a in ('May', 'April', 'unused') for b in ('May', 'July', 'April', 'unused')])
def test_two_runs_that_stop_one_after_the_other_leave_no_wrong_or_missing_card(tmp_path, monkeypatch, first, second, renewed):
    """The card of A is there. Two runs stop, at each pair of places, and then the page is A again."""
    pairs, names = 0, ('card.html', 'card.json')
    for one in range(20):
        for two in range(20):
            archive, official = tmp_path / f'{one}-{two}', Official(OLD)
            for text in ('April', *(['August'] if renewed else []), 'June'):
                day_with(official, text)
                official.run(archive)
            [folder] = [p.parent for p in cards(archive)]
            right = [(folder / name).read_text() for name in names]
            stopped = []
            for text, step in ((first, one), (second, two)):
                day_with(official, text)
                with monkeypatch.context() as patched:
                    stop_at(patched, step)
                    try:
                        official.run(archive)
                        stopped.append(False)
                    except Stopped:
                        stopped.append(True)
            if not all(stopped):
                break
            pairs += 1
            day_with(official, 'June')
            official.run(archive)
            now = [(folder / name).read_text() for name in names]
            # A card that was closed in between begins anew: then the page has not changed again since it was made.
            assert now == right or 'April' in (first, second) and rules_card.AGAIN not in now[0], (one, two)
            assert '[<June]' in now[1] and NOBODY not in now[0] and official.run(archive)['cards'] == [], (one, two)
            assert [p.name for p in (archive / 'cards').iterdir()] == [folder.name]
        if not stopped[0]:
            break
    assert pairs >= 6


@pytest.mark.parametrize('stopped, then', [('unused', 'June'), ('June', 'unused')])
def test_a_half_written_card_is_made_whole_again_before_anybody_has_read_the_page(tmp_path, monkeypatch, stopped, then):
    """The run that marks the card as unused, or opens it again, stops; then the registry goes back and no receipt says anything."""
    for step in range(20):
        archive, official = tmp_path / str(step), Official(OLD)
        for text in ('April', 'June', *(['unused'] if then == 'unused' else [])):
            day_with(official, text)
            official.run(archive)
        [folder] = [p.parent for p in cards(archive)]
        right = {p.name: p.read_text() for p in folder.glob('card.*')}
        official.spoil = {'north-bay': OUT_OF_SCOPE, 'south-bay': OUT_OF_SCOPE}
        day_with(official, stopped)
        with monkeypatch.context() as patched:
            stop_at(patched, step)
            try:
                official.run(archive, 1)
                break
            except Stopped:
                pass
        day_with(official, then)
        assert official.run(archive, 2)['unused_cards'] == {}
        assert {p.name: p.read_text() for p in folder.glob('card.*')} == right and (folder / 'about.json').is_file(), step
    assert step >= 4


def test_every_approved_version_is_on_the_card_and_both_whole_texts_are_on_its_page(tmp_path):
    other = OLD.replace('Two fish', 'Three fish')
    official = Official(OLD)
    official.approved = {1: other}
    for text in (OLD, other):  # a copy of each approved page is kept
        official.text = official.old = text
        official.run(tmp_path, areas=TWO_AREAS)
    official.old = OLD
    may, june = OLD.replace('April', 'May') + '  Kept\n    as it is.\n', OLD.replace('April', 'June') + '  Kept\n    as it is.\n'
    official.text = may
    official.run(tmp_path, 1, TWO_AREAS)  # so that both new texts are bundled
    official.text, official.earlier = june, {'north-bay': may}  # and now each region saw another one
    official.run(tmp_path, 2, TWO_AREAS)
    [path] = cards(tmp_path)
    card, html = json.loads(path.read_text()), (path.parent / 'card.html').read_text()
    for words in (card['details'], html):
        assert '(Test Coast 0)' in words and '(Test Coast 1)' in words and 'more than one new version' in words
    assert '[Three] fish' in card['details'] and '<del>Three</del> fish' in html and 'May' not in card['details']
    assert 'changed sentences only' in card['details']
    folded = re.findall(r'<details><summary>(.*?)</summary><pre>(.*?)</pre></details>', html, re.S)
    assert [(title, unescape(text)) for title, text in folded] == [
        ('The whole approved text (Test Coast 0)', OLD), ('The whole approved text (Test Coast 1)', other), ('The whole new text', june)]
    assert html.index('</table>') < html.index('<details>')


def test_an_area_that_joins_later_gets_its_comparison_too(tmp_path):
    official = Official(OLD)
    official.run(tmp_path, areas=TWO_AREAS)
    official.text, official.unread = OLD.replace('April', 'May'), ['south-bay']
    official.run(tmp_path, areas=TWO_AREAS)
    official.unread, official.approved = [], {1: 'A text that nobody kept.'}
    assert len(official.run(tmp_path, areas=TWO_AREAS)['cards']) == 1
    [path] = cards(tmp_path)
    card = json.loads(path.read_text())
    assert '(Test Coast 0)' in card['details'] and '(Test Coast 1)\nWe hold no copy' in card['details'] and card['why'] is None


def test_a_change_that_no_word_shows_is_said(tmp_path):
    official = Official(OLD)
    official.run(tmp_path)
    official.text = OLD.replace(' Two', '  Two')
    official.run(tmp_path)
    [path] = cards(tmp_path)
    for words in (json.loads(path.read_text())['details'], (path.parent / 'card.html').read_text()):
        assert 'We found no word that differs' in words
