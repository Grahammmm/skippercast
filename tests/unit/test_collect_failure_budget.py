"""One slow optional source must not use up the daily job (AGE-5157). The job publishes only after every region is
collected, so on 2026-12-17 (PDO index) and 2026-12-21 (CoastWatch ERDDAP) no forecast, tide or advisory went out.
Offline: the default HTTP session is replaced and the clock is moved by hand."""
from datetime import datetime, timezone
import json
import re

import pytest

from skippercast import http
from skippercast.pipeline import collect
from skippercast.platform.contracts import REPO
from tests.unit import test_collect_gliders as gliders, test_collect_hab_sampling as habs, test_collect_ifcb_imaging as ifcb

NOW = datetime(2026, 12, 21, 20, 0, tzinfo=timezone.utc)
PDO = collect.CLIMATE_INDICES['climate-pdo']
REGIONS = ('morro-bay', 'crescent-city')


@pytest.fixture
def clock(monkeypatch):
    state = {'t': 0.0}
    monkeypatch.setattr(collect, '_clock', lambda: state['t'])
    monkeypatch.setattr(collect, '_FAILED_SECONDS', {})
    monkeypatch.setattr(collect, '_RUNS', {})
    return state


class Provider:
    """A session whose reads take ``seconds`` and then answer, or fail while the host is in ``down``."""
    cache = None

    def __init__(self, clock, seconds=50, down=()):
        self.clock, self.seconds, self.down, self.asked = clock, seconds, set(down), []

    def get(self, url, timeout, attempts, **_options):
        host = url.split('/')[2]
        self.asked.append((host, timeout, attempts))
        self.clock['t'] += self.seconds if attempts > 1 or host not in self.down else timeout
        if host in self.down:
            raise http.TransportError('timed out')
        return http.Response(url, url, 200, http.Headers(), b'text', http.Receipt(url=url, status=200))


def ask(session, url, kind, now=NOW, previous=None, reads=1):
    return collect.source('x', 'X', kind, url, 24, lambda c: [{'text': c.get(url), 'content_sha256': 'a'} for _ in range(reads)][-1], now,
                          previous, client_factory=lambda clock: collect.Client(clock, session=session))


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


RULES, TIDES = 'https://wildlife.ca.gov/rules', 'https://api.tidesandcurrents.noaa.gov/tides'
LAST = {'data': {'text': 'last week'}, 'last_success_at': '2026-12-20T17:27:00Z', 'data_retrieved_at': '2026-12-20T17:27:00Z'}


def test_a_hung_host_is_tried_briefly_until_it_answers_and_the_others_are_always_asked(clock):
    provider = Provider(clock, down={'wildlife.ca.gov'})
    collect.begin_run(NOW)
    first = [ask(provider, RULES, 'page-watch', previous=LAST) for _ in range(4)]
    assert provider.asked == [('wildlife.ca.gov', 25, 2)] * 2  # 50 s each: the second passes the limit
    assert [(r['status'], r['data'], r['data_retrieved_at']) for r in first] == [('retained', LAST['data'], LAST['data_retrieved_at'])] * 4
    assert first[3]['requests'] == [] and first[3]['issue'] == 'RuntimeError: Not asked: failed reads of wildlife.ca.gov already took 100 s in this run'
    assert ask(provider, RULES, 'page-watch')['status'] == 'failed'  # no earlier copy: failed, never invented
    assert ask(provider, TIDES, 'prediction')['status'] == 'ok'
    clock['t'] += 120
    provider.asked.clear()
    assert [ask(provider, RULES, 'page-watch')['status'] for _ in range(3)] == ['failed'] * 3
    assert provider.asked == [('wildlife.ca.gov', 10, 1)]  # one short try, then the wait starts again
    clock['t'] += 120
    provider.down.clear()
    provider.asked.clear()
    assert [ask(provider, RULES, 'page-watch')['status'] for _ in range(3)] == ['ok'] * 3
    assert provider.asked == [('wildlife.ca.gov', 10, 1)] + [('wildlife.ca.gov', 25, 2)] * 2  # one answer and all is as before


def test_fast_failures_other_runs_and_the_live_cycle_keep_asking(clock):
    quick = Provider(clock, seconds=.2, down={'wildlife.ca.gov'})
    collect.begin_run(NOW)
    for _ in range(282):  # every read of the rules site in one run
        ask(quick, RULES, 'page-watch')
    assert quick.asked == [('wildlife.ca.gov', 25, 2)] * 282
    slow, live = Provider(clock, down={'wildlife.ca.gov'}), NOW.replace(hour=21)  # no begin_run: the live cycle, one region by hand
    for _ in range(20):
        ask(slow, RULES, 'page-watch', now=live)
        ask(slow, RULES, 'river-gauge', now=live)
    assert slow.asked == [('wildlife.ca.gov', 25, 2)] * 40
    next_run = NOW.replace(day=22)
    collect.begin_run(next_run)
    ask(slow, RULES, 'page-watch', now=next_run)
    assert slow.asked[40:] == [('wildlife.ca.gov', 25, 2)]


class RulesSite:
    """The rules site: gives a stand-in page (HTTP 200) for its first ``bad`` reads, then the real one; or fails."""
    cache = None

    def __init__(self, bad, status=200):
        self.bad, self.status, self.asked = bad, status, []

    def get(self, url, **_options):
        self.asked.append(url)
        if self.status != 200:
            receipt = http.Receipt(url=url, status=self.status)
            receipt.history.append({'attempt': 1, 'started_at': '2026-12-21T20:00:00Z', 'status': self.status, 'error_class': 'ForbiddenError'})
            error = http.SourceError('HTTP 403')
            error.receipt = receipt
            raise error
        page = b'Please try again' if len(self.asked) <= self.bad else b'<main>Bag limit: two lingcod</main>'
        return http.Response(url, url, 200, http.Headers(), page, http.Receipt(url=url, status=200))


@pytest.mark.parametrize('site, minutes, reads, status', [
    (RulesSite(0), 0, 1, 'ok'),
    (RulesSite(1), 0, 2, 'ok'),               # the stand-in had gone by the end of the region
    (RulesSite(9), 0, 2, 'retained'),         # still there: one more read, never a third; the warning stays
    (RulesSite(1), 12, 1, 'retained'),        # too late in the run
    (RulesSite(0, status=403), 0, 1, 'retained'),  # refused, not a stand-in
])
def test_a_rule_page_that_came_back_as_a_stand_in_is_read_once_more_at_the_end(monkeypatch, clock, site, minutes, reads, status):
    from skippercast.pipeline import regulations
    job, = regulations.watch_jobs({'cdfw-rules': {'name': 'CDFW rules', 'url': RULES, 'keywords': ['lingcod']}})
    real, order, original = collect.source, [], collect.settings

    def fake(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
        order.append(ident)
        if ident == job[0]:
            return real(ident, name, kind, url, max_age, loader, now, previous, client_factory=lambda at: collect.Client(at, session=site))
        return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': '2026-12-21T20:00:00Z', 'max_age_hours': max_age,
                'status': 'failed', 'data': None, 'requests': []}
    monkeypatch.setattr(collect, 'source', fake)
    monkeypatch.setattr(collect, 'watch_jobs', lambda watches: [job])
    monkeypatch.setattr(collect, 'grid_loader', lambda *args, **kwargs: None)
    monkeypatch.setattr(collect, 'settings', lambda region: {**original(region), 'report_ports': {}})
    old = {'status': 'ok', 'kind': 'page-watch', 'data': {'content_sha256': 'old'}, 'last_success_at': '2026-12-20T17:27:00Z', 'data_retrieved_at': '2026-12-20T17:27:00Z'}
    monkeypatch.setattr(collect, 'previous_for_region', lambda previous, region: {'sources': {job[0]: old}})
    collect.begin_run(NOW)
    clock['t'] = minutes * 60.0
    row = collect.collect(NOW, previous={}, days=1)['sources'][job[0]]
    assert (len(site.asked), len(row['requests']), row['status']) == (reads, reads, status)
    if reads == 2:
        assert order[-1] == job[0]  # after every other source
    if status == 'retained':
        assert (row['data'], row['last_success_at']) == (old['data'], old['last_success_at'])  # never restamped
        assert row['issue']


def test_slow_answers_stop_the_optional_sources_twelve_minutes_into_a_run(clock):
    provider, river = Provider(clock, seconds=100), 'https://waterservices.usgs.gov/iv'
    collect.begin_run(NOW)
    assert [ask(provider, river, 'river-gauge', previous=LAST)['status'] for _ in range(6)] == ['ok'] * 6
    late = ask(provider, river, 'river-gauge', previous=LAST, reads=5)  # from 600 s: a source of many files stops between two of them
    assert len(provider.asked) == 8 and clock['t'] == 800
    assert (late['status'], late['data'], late['data_retrieved_at']) == ('retained', LAST['data'], LAST['data_retrieved_at'])
    assert late['issue'] == 'RuntimeError: Not asked: optional sources stop 12 minutes into a run'
    assert ask(provider, TIDES, 'prediction')['status'] == ask(provider, RULES, 'page-watch')['status'] == 'ok'


SANTA_CRUZ = 'santa-cruz-monterey-bay'
# Kind -> (answers by a part of the URL, the read that ends at 12 minutes). Each loader lists an item it could not read
# and goes on, so it has half a layer by then: one glider of two, one pier of two, one camera of two.
HALF_READ = {
    'glider': ({'allDatasets': gliders.INDEX, 'sp999-later': gliders.HEAD + gliders.SPRAY_UNITS + gliders.rows(
        1, '2026-12-10T19:00:00Z', 36.75, -122.15, [(3.0, 18.0, 33.7, 1, 1)] * 4), 'sp055-': gliders.SPRAY}, 'sp999-later'),
    'hab-sampling': ({'HABs-SantaCruzWharf': habs.LIVE['CalPolyPier'], 'HABs-MontereyWharf': habs.LIVE['CalPolyPier']}, 'HABs-SantaCruz'),
    'ifcb-imaging': ({f'{call}?dataset={site}': json.dumps(answer) for site in collect.IFCB_SITES[SANTA_CRUZ] for call, answer in
                      (('most_recent_bin', ifcb.latest('2026-12-08T21:07:22Z')), ('concentration', ifcb.series(ifcb.WHARF)))},
                     'concentration?dataset=santa-cruz'),
}


@pytest.mark.parametrize('kind', HALF_READ)
def test_a_layer_half_read_at_the_limit_keeps_its_last_whole_copy(monkeypatch, clock, kind):
    now, (answers, last_in_time) = gliders.NOW, HALF_READ[kind]
    asked, loaders = [], {}

    class Session:
        cache = None

        def get(self, url, **_options):
            asked.append(url)
            clock['t'] += 720 * (last_in_time in url and limited)
            body = next(text for part, text in answers.items() if part in url).encode()
            return http.Response(url, url, 200, http.Headers(), body, http.Receipt(url=url, status=200))

    def job(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
        loaders[kind] = loader
        return {'id': ident, 'kind': kind, 'status': 'ok', 'data': {}}

    original = collect.settings
    with monkeypatch.context() as patch:
        patch.setattr(collect, 'settings', lambda region: {**original(region), 'report_ports': {}})
        patch.setattr(collect, 'grid_loader', lambda *_args: None)
        patch.setattr(collect, 'source', job)
        collect.collect(now, region_id=SANTA_CRUZ)

    def layer(previous=None):
        collect.begin_run(now)
        return collect.source(kind, kind, kind, 'https://example.gov', 21 * 24, loaders[kind], now, previous,
                              client_factory=lambda clock: collect.Client(clock, session=Session()))
    limited = False
    whole = layer()
    items = whole['data']['gliders' if kind == 'glider' else 'sites']
    assert whole['status'] == 'ok' and len(items) == 2
    reads, limited = len(asked), True
    late = layer({**LAST, 'data': whole['data']})
    assert reads < len(asked) < 2 * reads  # some reads answered, then no more were sent
    assert (late['status'], late['data'], late['data_retrieved_at']) == ('retained', whole['data'], LAST['data_retrieved_at'])
    assert late['issue'] == 'RuntimeError: Not asked: optional sources stop 12 minutes into a run'
    assert (layer()['status'], layer()['data']) == ('failed', None)  # no earlier copy: half a layer is not shown as a whole one


def test_the_limit_leaves_time_to_finish_and_publish():
    """12-15 to 12-21: collection had 18 minutes at most, after 1.3 for setup and with up to 5.6 from its end to the publication."""
    job = (REPO / '.github/workflows/daily-data.yml').read_text().split('\n  refresh:\n')[1]
    assert collect.OPTIONAL_RUN_SECONDS / 60 + 13 <= int(re.search(r'timeout-minutes: (\d+)', job)[1])


def test_the_daily_refresh_shares_one_climate_file_and_starts_the_limits_but_the_live_one_does_not(monkeypatch, clock, tmp_path):
    from scripts import refresh_regions
    provider, seen, live_runs = Provider(clock, seconds=5), [], []

    def daily(now, _prior, region_id):
        rows = [ask(provider, PDO, 'climate-index', now=now) for _ in range(2)]
        seen.append((region_id, now in collect._RUNS, [r['status'] for r in rows], [r['requests'][0]['http_status'] for r in rows]))
        raise ValueError('nothing to write in this test')

    def live(now, _prior, region_id):
        live_runs.append(now in collect._RUNS)
        raise ValueError('nothing to write in this test')
    monkeypatch.setattr(refresh_regions, 'daily', daily)
    monkeypatch.setattr(refresh_regions, 'live', live)
    refresh_regions.refresh('daily', tmp_path / 'daily')
    assert len(seen) > 20 and all(row[1:] == (True, ['ok', 'ok'], [200, 200]) for row in seen)
    assert provider.asked == [('www.ncei.noaa.gov', 25, 2)]
    refresh_regions.refresh('live', tmp_path / 'live')
    assert len(live_runs) > 20 and not any(live_runs)


def test_a_failed_climate_file_is_asked_again_for_the_next_region(clock):
    provider = Provider(clock, seconds=5, down={'www.ncei.noaa.gov'})
    assert ask(provider, PDO, 'climate-index')['status'] == 'failed'
    provider.down.clear()
    assert [ask(provider, PDO, 'climate-index')['status'] for _ in range(2)] == ['ok'] * 2
    assert len(provider.asked) == 2
