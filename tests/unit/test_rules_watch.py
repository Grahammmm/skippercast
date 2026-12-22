"""The clocks that say when a changed or unreachable rules source needs somebody (AGE-7408)."""
from datetime import datetime, timedelta, timezone

import pytest

from scripts.report_regulations import _status_line
from skippercast.pipeline.rules_watch import carry

START = datetime(2027, 1, 10, 12, tzinfo=timezone.utc)


def receipt(status, *, valid=True, reviewed='reviewed'):
    return {'valid_for_current_date': valid, 'rules_review_status': reviewed,
            'checks': {'used': {'status': status}, 'link': {'status': 'changed'}},
            'species': {'lingcod': {'name': 'Lingcod', 'required_sources': ['used']}},
            'areas': {'bar': {'name': 'The Bar', 'required_sources': ['used']}}}


def run(statuses, hours=24):
    """One receipt per status, ``hours`` apart, each carrying the last."""
    previous = None
    for index, status in enumerate(statuses):
        previous = carry(receipt(status), previous, START + index * timedelta(hours=hours))
    return previous['rules_watch']


def test_a_change_is_stale_only_after_48_hours_and_a_link_page_never_counts():
    assert run(['unchanged'])['state'] == 'unchanged'          # the "link" page has changed throughout
    assert run(['changed'] * 3)['state'] == 'changed-needs-review'   # 48 h exactly
    stale = run(['changed'] * 4)
    assert (stale['state'], stale['species'], stale['areas']) == ('stale', ['Lingcod'], ['The Bar'])
    assert stale['sources'] == [{'id': 'used', 'problem': 'changed', 'hours': 72, 'stale': True}]


def test_unreachable_has_72_hours_and_only_a_matching_read_clears_a_change():
    assert run(['unavailable'] * 4)['state'] == 'unreachable'
    assert run(['unavailable'] * 5)['state'] == 'stale'
    # One failed read between two changed reads does not restart the change clock.
    assert run(['changed', 'changed', 'unavailable', 'changed'])['state'] == 'stale'
    assert run(['changed', 'changed', 'changed', 'unavailable'])['state'] == 'stale'
    assert run(['changed', 'changed', 'changed', 'unchanged', 'changed'])['state'] == 'changed-needs-review'


@pytest.mark.parametrize('status, problem', [('changed', 'changed'), ('unavailable', 'unreachable')])
def test_leaving_the_scope_and_coming_back_does_not_restart_either_clock(status, problem):
    watch = run([status, 'out-of-scope', 'out-of-scope', 'out-of-scope', status])
    assert watch['state'] == 'stale'
    assert watch['sources'] == [{'id': 'used', 'problem': problem, 'hours': 96, 'stale': True}]


def test_a_changed_source_that_goes_dark_reports_the_clock_that_made_it_stale():
    watch = run(['changed'] * 4 + ['unavailable'])
    assert watch['sources'] == [{'id': 'used', 'problem': 'changed', 'hours': 96, 'stale': True},
                                {'id': 'used', 'problem': 'unreachable', 'hours': 0, 'stale': False}]
    assert _status_line('morro-bay', watch) == '- morro-bay: stale (used changed 96 h; used unreachable 0 h)'


def test_an_ended_review_period_is_stale_and_an_unreadable_previous_receipt_restarts_the_clock():
    ended = carry(receipt('unchanged', valid=False), None, START)['rules_watch']
    assert (ended['state'], ended['species']) == ('stale', ['Lingcod'])
    for previous in ('text', {'checks': []}, {'checks': {'used': {'changed_since': 'yesterday'}}},
                     {'checks': {'used': {'changed_since': '2099-01-01T00:00:00Z'}}}):
        health = carry(receipt('changed'), previous, START)
        assert health['checks']['used']['changed_since'] == '2027-01-10T12:00:00Z'


def test_the_report_line_names_the_source_and_its_age():
    assert _status_line('morro-bay', run(['unchanged'])) == '- morro-bay: unchanged'
    assert _status_line('morro-bay', run(['changed'] * 4)) == '- morro-bay: stale (used changed 72 h)'
