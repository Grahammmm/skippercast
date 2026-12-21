"""One slow optional source must not use up the daily job (AGE-5157). The job publishes only after every region is
collected, so on 2026-12-17 (PDO index) and 2026-12-21 (CoastWatch ERDDAP) no forecast, tide or advisory went out.
Offline: the default HTTP session is replaced and the clock is moved by hand."""
from datetime import datetime, timezone

import pytest

from skippercast import http
from skippercast.pipeline import collect

NOW = datetime(2026, 12, 21, 20, 0, tzinfo=timezone.utc)
PDO = collect.CLIMATE_INDICES['climate-pdo']
REGIONS = ('morro-bay', 'crescent-city')


@pytest.fixture
def clock(monkeypatch):
    state = {'t': 0.0}
    monkeypatch.setattr(collect, '_clock', lambda: state['t'])
    monkeypatch.setattr(collect, '_FAILED_SECONDS', {})
    return state


def read(clock, status, seconds, asked, previous=None):
    """One source() read whose loader takes ``seconds`` and then succeeds or raises."""
    def loader(_client):
        asked.append(status)
        clock['t'] += seconds
        if status != 'ok':
            raise TimeoutError('timed out')
        return {'value': 1}
    return lambda skip: collect.source('x', 'X', 'glider-test', 'https://example.gov/x', 24, skip or loader, NOW, previous,
                                       client_factory=lambda _now: type('C', (), {'requests': []})())


def test_a_source_past_its_failure_budget_keeps_its_last_good_copy_unasked(clock):
    asked, previous = [], {'data': {'value': 0}, 'last_success_at': '2026-12-20T17:27:00Z', 'data_retrieved_at': '2026-12-20T17:27:00Z'}
    results = [collect.budgeted(read(clock, 'failed', 51, asked, previous), 'x', 'mur-sst', NOW) for _ in range(4)]
    assert len(asked) == 2  # one timed-out read is forgiven, the second is the last
    assert [r['status'] for r in results] == ['retained'] * 4
    assert results[3]['data'] == {'value': 0} and results[3]['last_success_at'] == '2026-12-20T17:27:00Z'  # never restamped
    assert 'Not asked' in results[3]['issue'] and 'TimeoutError' in results[1]['issue']
    first_run = collect.budgeted(read(clock, 'failed', 51, asked), 'x', 'mur-sst', NOW)
    assert (first_run['status'], first_run['data']) == ('failed', None)  # no earlier copy: failed, never invented
    assert len(asked) == 2


def test_slow_success_other_sources_the_next_run_and_critical_kinds_are_still_asked(clock):
    asked = []
    for _ in range(5):
        assert collect.budgeted(read(clock, 'ok', 90, asked), 'x', 'river-gauge', NOW)['status'] == 'ok'
    for _ in range(5):
        collect.budgeted(read(clock, 'failed', 90, asked), 'model', 'forecast', NOW)
    assert len(asked) == 10
    collect.budgeted(read(clock, 'failed', 90, asked), 'x', 'river-gauge', NOW)
    collect.budgeted(read(clock, 'failed', 90, asked), 'y', 'river-gauge', NOW)
    collect.budgeted(read(clock, 'failed', 90, asked), 'x', 'river-gauge', NOW.replace(day=22))
    assert len(asked) == 13


def test_forecast_buoy_tide_and_advisory_kinds_are_never_optional():
    from scripts.check_feed_freshness import HEALTH
    assert not collect.OPTIONAL_KINDS & {*HEALTH['critical_kinds'], 'marine-forecast', 'hrrr-wind', 'boundaries', 'page-watch', 'pdf-watch'}


def test_a_hung_index_is_asked_once_across_regions_while_critical_sources_are_always_asked(monkeypatch, clock):
    urls = []

    class Down:
        cache = None

        def get(self, url, **_options):
            urls.append(url)
            if url == PDO:
                clock['t'] += 290  # what each region waited on 2026-12-17
            raise http.SourceError('down')

    original = collect.settings
    monkeypatch.setattr(collect, 'settings', lambda region: {**original(region), 'report_ports': {}})
    # The real grid adapters need the GIS packages; a read through the same client is enough here.
    monkeypatch.setattr(collect, 'grid_loader', lambda *_args: lambda client: client.get('https://example.gov/grid'))
    monkeypatch.setattr(collect.http, 'default_session', Down)
    monkeypatch.setattr(collect, 'client_factory', lambda session=None, cache=...: lambda now: collect.Client(now, session=Down()))
    feeds = [collect.collect(NOW, region_id=region) for region in REGIONS]
    assert urls.count(PDO) == 1
    assert all(feed['sources']['climate-pdo']['status'] == 'failed' for feed in feeds)
    for kind in ('forecast', 'advisory', 'prediction', 'observation'):
        rows = [row for feed in feeds for row in feed['sources'].values() if row['kind'] == kind]
        assert rows and not any('Not asked' in row['issue'] for row in rows), kind
