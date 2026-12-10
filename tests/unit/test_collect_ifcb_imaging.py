"""Fish Brain feed intake (AGE-2170): the daily feed reads the California IFCB network (D0065) under its own kind. Each site's
newest bin with a value, the 24 h mean ending there and daily means; the dashboard's 0 (its stand-in for a missing bin)
is never read as a zero concentration; bins after the read are left out; a site past the 14-day window keeps only its
newest bin time and costs no series read; a failed site read is listed, not fatal; a changed answer fails the job."""
from datetime import datetime, timezone
import json

import pytest

from skippercast.pipeline import collect, parsers

NOW = datetime(2026, 12, 9, 10, 0, tzinfo=timezone.utc)
STAMP = '2026-12-09T10:00:00Z'
API = 'https://ifcb.caloos.org/api/'


def latest(ts, pid='D20261208T210722_IFCB104'):
    # api/most_recent_bin as served 2026-12-09 (instrument temperature and humidity are not read).
    return {'pid': pid, 'timestamp': ts, 'time_since': 46944, 'temperature': 16.64, 'humidity': 6.47}


def series(points, axis='ROIs / ml', resolution='bin'):
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return {'x': xs, 'x-range': {'start': xs[0] if xs else None, 'end': xs[-1] if xs else None}, 'y': ys,
            'y-axis': axis, 'resolution': resolution}


# Santa Cruz wharf bins (values from the live series of 2026-12-08, trimmed), one 0 (the dashboard's missing value).
WHARF = [('2026-12-07T08:00:00Z', 22.0), ('2026-12-07T23:00:00Z', 18.0), ('2026-12-08T01:25:54Z', 15.874265184335894),
         ('2026-12-08T01:49:39Z', 0), ('2026-12-08T20:43:36Z', 14.0), ('2026-12-08T21:07:22Z', 39.69)]


def test_ifcb_site_newest_bin_24h_mean_and_daily_means():
    r = parsers.ifcb_sites({'santa-cruz-municipal-wharf': (latest('2026-12-08T21:07:22Z'), series(WHARF))}, NOW)
    s = r['sites'][0]
    assert (r['sample_at'], s['time'], s['newest_bin_at'], s['concentration']) == (
        '2026-12-08T21:07:22Z', '2026-12-08T21:07:22Z', '2026-12-08T21:07:22Z', 39.69)
    # 24 h ending at the newest bin: 2026-12-07T23:00 onwards, the 0 left out (never a zero concentration).
    assert (s['bins_24h'], s['mean_24h']) == (4, round((18.0 + 15.874265184335894 + 14.0 + 39.69) / 4, 2))
    assert s['daily'] == [{'date': '2026-12-07', 'mean': 20.0, 'bins': 2},
                          {'date': '2026-12-08', 'mean': round((15.874265184335894 + 14.0 + 39.69) / 3, 2), 'bins': 3}]
    assert r['issues'] == ['santa-cruz-municipal-wharf: 1 bins without a value (left out)']
    assert r['units'] == {'concentration': 'ROIs/mL', 'mean_24h': 'ROIs/mL'} and 'IFCB' in r['license']
    json.dumps(r, allow_nan=False)


def test_ifcb_future_bins_and_unreadable_values_are_left_out():
    points = WHARF + [('2026-12-09T12:00:00Z', 55.0)]
    points[0] = ('2026-12-07T08:00:00Z', -3.0)
    points[1] = ('2026-12-07T23:00:00Z', None)
    r = parsers.ifcb_sites({'w': (latest('2026-12-08T21:07:22Z'), series(points))}, NOW)
    s = r['sites'][0]
    assert (r['sample_at'], s['future_bins'], s['concentration']) == ('2026-12-08T21:07:22Z', 1, 39.69)
    assert [d['date'] for d in s['daily']] == ['2026-12-08']
    assert 'w: 1 bins dated after the read (left out)' in r['issues']


def test_ifcb_site_past_the_window_keeps_only_its_newest_bin_time_and_a_failed_read_is_listed():
    r = parsers.ifcb_sites({'santa-cruz-municipal-wharf': (latest('2026-12-08T21:07:22Z'), series(WHARF)),
                            'del-mar-mooring': (latest('2026-10-22T14:07:45Z'), None),
                            'mbari-power-buoy': ConnectionError('HTTP 500')}, NOW)
    old = r['sites'][1]
    assert (old['site'], old['time'], old['newest_bin_at'], old['concentration'], old['mean_24h'], old['daily']) == (
        'del-mar-mooring', None, '2026-10-22T14:07:45Z', None, None, [])
    assert r['missing_sites'] == ['mbari-power-buoy'] and r['sample_at'] == '2026-12-08T21:07:22Z'
    assert 'mbari-power-buoy: read failed (ConnectionError)' in r['issues']


@pytest.mark.parametrize('reads', [
    {'w': (latest('2026-10-22T14:07:45Z'), None)},  # no site in the window
    {'w': ConnectionError('down')},  # every read failed
    {'w': (latest('2026-12-08T21:07:22Z'), series([('2026-12-08T21:07:22Z', 0)]))},  # only the missing stand-in
])
def test_ifcb_no_site_with_a_value_fails(reads):
    with pytest.raises(ValueError):
        parsers.ifcb_sites(reads, NOW)


@pytest.mark.parametrize('bad', [
    series(WHARF, axis='cells / ml'),  # another metric
    series(WHARF, resolution='day'),  # day buckets dated at noon, not bins
    {**series(WHARF), 'y': [1.0]},  # times and values differ in length
    {'x': [p[0] for p in WHARF]},  # no values
    series([('2026-12-08 21:07:22', 5.0)]),  # no zone
    '<html>500</html>',
])
def test_ifcb_changed_series_fails(bad):
    with pytest.raises(ValueError):
        parsers.ifcb_sites({'w': (latest('2026-12-08T21:07:22Z'), bad)}, NOW)


@pytest.mark.parametrize('bad', [{'timestamp': '2026-12-08T21:07:22Z'}, latest(None), latest('2026-12-08'), []])
def test_ifcb_changed_newest_bin_answer_fails(bad):
    with pytest.raises((ValueError, TypeError)):
        parsers.ifcb_in_window(bad, NOW)


class SiteClient:
    """The dashboard as the job sees it: Santa Cruz in the window, MBARI paused past it, a third site down."""
    urls = []
    answers = {
        'santa-cruz-municipal-wharf': (latest('2026-12-08T21:07:22Z'), series(WHARF)),
        'mbari-power-buoy': (latest('2026-11-20T08:16:31Z', 'D20261120T081631_IFCB161'), None),
    }

    def __init__(self, _now):
        self.requests = []

    def get(self, url, as_json=False):
        SiteClient.urls.append((url, as_json))
        for site, (newest, bins) in self.answers.items():
            if f'dataset={site}' in url:
                return newest if 'most_recent_bin' in url else bins
        raise ConnectionError('HTTP 500')


LOADERS = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    LOADERS[ident] = (kind, url, max_age, loader)
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP, 'data_retrieved_at': STAMP}


def build(monkeypatch, region, sites=None):
    original = collect.settings
    LOADERS.clear()
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
        mp.setattr(collect, 'source', fake_source)
        if sites is not None:
            mp.setattr(collect, 'IFCB_SITES', {region: sites})
        return collect.collect(NOW, region_id=region)


def test_only_regions_with_an_ifcb_site_read_it(monkeypatch):
    assert 'ifcb-imaging' not in build(monkeypatch, 'morro-bay')['sources']
    job = build(monkeypatch, 'santa-cruz-monterey-bay')['sources']['ifcb-imaging']
    assert (job['kind'], job['max_age_hours']) == ('ifcb-imaging', 336)
    assert job['url'] == API + 'most_recent_bin?dataset=santa-cruz-municipal-wharf'


def test_job_reads_a_series_only_for_a_site_in_the_window_and_lists_a_failed_site(monkeypatch):
    build(monkeypatch, 'santa-cruz-monterey-bay', ('santa-cruz-municipal-wharf', 'mbari-power-buoy', 'stearns-wharf'))
    kind, url, max_age, loader = LOADERS['ifcb-imaging']
    SiteClient.urls = []
    result = collect.source('ifcb-imaging', 'IFCB', kind, url, max_age, loader, NOW, client_factory=SiteClient)
    assert result['status'] == 'ok' and result['data']['sample_at'] == '2026-12-08T21:07:22Z'
    assert SiteClient.urls == [
        (API + 'most_recent_bin?dataset=santa-cruz-municipal-wharf', True),
        (API + 'time-series/concentration?dataset=santa-cruz-municipal-wharf&resolution=bin&start=2026-11-25T10%3A00%3A00Z', True),
        (API + 'most_recent_bin?dataset=mbari-power-buoy', True),
        (API + 'most_recent_bin?dataset=stearns-wharf', True)]
    data = result['data']
    assert [s['site'] for s in data['sites']] == ['santa-cruz-municipal-wharf', 'mbari-power-buoy']
    assert data['sites'][1]['time'] is None and data['missing_sites'] == ['stearns-wharf']


def test_job_fails_on_a_changed_newest_bin_answer_and_is_stale_past_14_days(monkeypatch):
    build(monkeypatch, 'santa-cruz-monterey-bay', ('santa-cruz-municipal-wharf',))
    kind, url, max_age, loader = LOADERS['ifcb-imaging']
    with monkeypatch.context() as mp:
        mp.setattr(SiteClient, 'answers', {'santa-cruz-municipal-wharf': ({'timestamp': '2026-12-08T21:07:22Z'}, None)})
        failed = collect.source('ifcb-imaging', 'IFCB', kind, url, max_age, loader, NOW, client_factory=SiteClient)
    assert failed['status'] == 'failed' and 'most_recent_bin' in failed['issue']
    # Judged on 12-22 23:00Z, the newest bin (12-08 21:07Z) is 14 d 2 h old: past the 336 h limit, stale.
    late = datetime(2026, 12, 22, 23, tzinfo=timezone.utc)
    build(monkeypatch, 'santa-cruz-monterey-bay', ('santa-cruz-municipal-wharf',))
    kind, url, max_age, loader = LOADERS['ifcb-imaging']
    stale = collect.source('ifcb-imaging', 'IFCB', kind, url, max_age, loader, late, client_factory=SiteClient)
    assert stale['status'] == 'stale'


def test_public_daily_feed_carries_ifcb_with_its_source_credit(monkeypatch, tmp_path):
    # The owner approved publishing IFCB reads with source credit (2026-12-09). The daily writer publishes
    # regions/<region>/latest.json and history/<day>.json to the public data branch (/feeds/data/), so check those
    # files: the IFCB source keeps its credit, licence and dashboard URL, and its sites carry only the approved fields.
    from scripts import refresh_regions
    from skippercast.platform.contracts import load_region

    real_source, original = collect.source, collect.settings

    def one_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
        if ident == 'ifcb-imaging':
            return real_source(ident, name, kind, url, max_age, loader, now, previous, client_factory=SiteClient)
        return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
                'status': 'failed', 'data': None, 'issue': 'offline test', 'requests': []}

    monkeypatch.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
    monkeypatch.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
    monkeypatch.setattr(collect, 'source', one_source)
    monkeypatch.setattr(collect, 'IFCB_SITES', {'santa-cruz-monterey-bay': ('santa-cruz-municipal-wharf',
                                                                          'mbari-power-buoy')})
    region = load_region('santa-cruz-monterey-bay')
    refresh_regions.refresh_region('daily', region, tmp_path, None, NOW, 'morro-bay')
    target = tmp_path / 'regions' / 'santa-cruz-monterey-bay'
    for path in (target / 'latest.json', target / 'history' / '2026-12-09.json'):
        row = json.loads(path.read_text(encoding='utf-8'))['sources']['ifcb-imaging']
        assert (row['status'], row['kind']) == ('ok', 'ifcb-imaging'), path
        assert row['name'] == 'California IFCB network particle concentration (ifcb.caloos.org, SCCOOS)'
        assert row['url'] == API + 'most_recent_bin?dataset=santa-cruz-municipal-wharf'
        data = row['data']
        assert data['credit'] == parsers.IFCB_CREDIT
        assert 'California IFCB network' in data['credit'] and 'ifcb.caloos.org' in data['credit']
        assert 'SCCOOS' in data['credit'] and 'attribute the California IFCB network and SCCOOS' in data['license']
        assert 'not species counts' in data['note']
        assert [s['site'] for s in data['sites']] == ['santa-cruz-municipal-wharf', 'mbari-power-buoy']
        assert data['sites'][0]['concentration'] == 39.69
        # Only the reviewed per-site fields go out: no coordinates, instrument temperature/humidity or bin ids.
        allowed = {'site', 'time', 'newest_bin_at', 'concentration', 'mean_24h', 'bins_24h', 'daily', 'future_bins'}
        assert all(set(s) <= allowed for s in data['sites'])
        assert not {'pid', 'temperature', 'humidity', 'lat', 'lon', 'latitude', 'longitude'} & set(
            json.dumps(data).replace('"', ' ').split())
