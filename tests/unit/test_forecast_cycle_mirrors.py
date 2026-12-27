"""latest_cycle asks both hosts of the provider per cycle, newest cycle first, and never mistakes an outage for a gap."""
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from skippercast.forecast import fetch
from skippercast.forecast.models import ECMWF_GOOGLE, ECMWF_PORTAL, GFS_AWS, GFS_GOOGLE, MODELS

NOW = datetime(2026, 11, 1, 23, 30, tzinfo=timezone.utc)
FAMILIES = {'ecmwf': (MODELS['ecmwf_ifs025'], ECMWF_GOOGLE, ECMWF_PORTAL, 12, 0),
            'gfs': (MODELS['gfs_global'], GFS_AWS, GFS_GOOGLE, 18, 12)}


@pytest.fixture(params=FAMILIES)
def case(request, monkeypatch):
    """The model and, for its newest and previous cycle, (cycle, index URL on the first host, on the second)."""
    monkeypatch.setattr(fetch, '_FAILED', set())
    model, first, second, newest, previous = FAMILIES[request.param]

    def urls(hour):
        cycle = datetime(2026, 11, 1, hour, tzinfo=timezone.utc)
        return cycle, *(fetch.index_url(model, cycle, model.steps[-1], base) for base in (first, second))

    return SimpleNamespace(model=model, newest=urls(newest), previous=urls(previous))


def probe(monkeypatch, answers):
    """Replace `exists`; `answers` maps URL -> bool or exception. Unlisted URLs are missing. Returns the call log."""
    calls = []

    def exists(url):
        calls.append(url)
        answer = answers.get(url, False)
        if isinstance(answer, BaseException):
            raise answer
        return answer

    monkeypatch.setattr(fetch, 'exists', exists)
    return calls


def test_second_host_serves_newest_cycle_when_the_first_lacks_it(monkeypatch, case):
    (newest, _, second), (_, old, _) = case.newest, case.previous
    probe(monkeypatch, {second: True, old: True})
    assert fetch.latest_cycle(case.model, NOW) == newest


def test_transport_error_moves_on_to_the_second_host_and_asks_it_first_from_then_on(monkeypatch, case):
    newest, first, second = case.newest
    calls = probe(monkeypatch, {first: OSError('down'), second: True})
    assert fetch.latest_cycle(case.model, NOW) == newest
    assert calls == [first, second]
    assert fetch.latest_cycle(case.model, NOW) == newest
    assert calls == [first, second, second]


def test_both_hosts_missing_falls_to_next_cycle_then_none(monkeypatch, case):
    (_, first, second), (previous, _, old) = case.newest, case.previous
    probe(monkeypatch, {first: OSError('down'), old: True})
    assert fetch.latest_cycle(case.model, NOW) == previous
    calls = probe(monkeypatch, {first: OSError('down')})
    assert fetch.latest_cycle(case.model, NOW, lookback_hours=12) is None
    assert second in calls


def test_first_host_success_does_not_ask_the_second(monkeypatch, case):
    newest, first, _ = case.newest
    calls = probe(monkeypatch, {first: True})
    assert fetch.latest_cycle(case.model, NOW) == newest
    assert calls == [first]


def test_no_answer_from_either_host_is_an_error_not_an_older_cycle(monkeypatch, case):
    (_, first, second), (_, old, _) = case.newest, case.previous
    probe(monkeypatch, {first: OSError('down'), second: OSError('also down'), old: True})
    with pytest.raises(OSError, match='also down'):
        fetch.latest_cycle(case.model, NOW)
