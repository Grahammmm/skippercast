"""IOOS Glider DAC profiles (registry D0018) in the daily feed (spec fb-feed-intake-erddap-1210, AGE-2685): every region
reads the DAC's dataset index and each overlapping, recently surfaced deployment's last rows through the polite ERDDAP
session (one URL each for the whole run), and keeps each glider's newest profile inside the region. QARTOD pass or not
evaluated only; flagged, NaN, out-of-range, future or outside-the-region readings are left out, never 0; no glider in the
region is "missing". Offline: replies shaped as the live 2026-12-10 reads (Spray sp055, Slocum calanus)."""
from datetime import datetime, timedelta, timezone

import pytest

from scripts.check_feed_freshness import degraded_sources
from skippercast.pipeline import collect, erddap_polite, parsers

NOW = datetime(2026, 12, 10, 21, 0, tzinfo=timezone.utc)
MONTEREY = {'latitude': [36.5, 37.1], 'longitude': [-122.6, -121.8]}
MORRO = {'latitude': [34.95, 35.7], 'longitude': [-121.95, -120.7]}
INDEX_HEAD = ('datasetID,minLatitude,maxLatitude,minLongitude,maxLongitude,maxTime\n'
              ',degrees_north,degrees_north,degrees_east,degrees_east,UTC\n')
INDEX = INDEX_HEAD + '\n'.join([
    'sp055-20260930T1713,35.121775,36.97185,-125.607675,-121.87035,2026-12-10T18:34:45Z',
    'calanus-20261207T2005,32.64,32.73,-117.86,-117.33,2026-12-10T11:07:33Z',  # far south: no overlap
    'sp028-20260827T1543,37.20,38.50,-126.19,-123.28,2026-12-08T15:35:45Z',    # no overlap, and too old
    'old-glider,36.6,36.9,-122.3,-122.0,2026-12-09T12:00:00Z',                 # overlaps, 33 h old: out
    'future-glider,36.6,36.9,-122.3,-122.0,2026-12-10T23:30:00Z',              # 2.5 h ahead: out
    'sp999-later,36.7,36.8,-122.2,-122.1,2026-12-10T19:00:00Z',
]) + '\n'
HEAD = ','.join(parsers.GLIDER_COLUMNS) + '\n'
SPRAY_UNITS = ',UTC,degrees_north,degrees_east,m,degree_C,1,1,1\n'
SLOCUM_UNITS = ',UTC,degrees_north,degrees_east,m,degrees_C,1e-3,1,1\n'


def rows(profile, at, lat, lon, readings):
    return ''.join(f'{profile},{at},{lat},{lon},{d},{t},{s},{tf},{sf}\n' for d, t, s, tf, sf in readings)


GOOD = [(2.3, 18.632, 33.705, 1, 1), (9.0, 18.601, 33.702, 1, 1), (24.1, 18.5, 33.7, 1, 1), (51.0, 18.2, 33.71, 1, 3),
        (98.0, 17.0, 33.56, 3, 1), (103.0, 16.9, 33.55, 1, 1), (112.1, 16.63, 33.505, 1, 1)]
SPRAY = HEAD + SPRAY_UNITS + (
    rows(656, '2026-12-10T16:42:30Z', 36.8422, -122.123, [(3.0, 18.0, 33.7, 1, 1)] * 4)  # older profile in the region
    + rows(657, '2026-12-10T17:36:00Z', 36.83995, -122.1275, GOOD)                       # the newest full one
    + rows(658, '2026-12-10T18:34:45Z', 36.836675, -122.1329, [(2.3, 18.6, 33.7, 1, 1), (5.0, float('nan'), 33.7, 9, 1),
                                                               (8.9, 50.0, 33.7, 1, 1)])  # cut off: 1 kept temp
    + rows(659, '2026-12-10T22:00:00Z', 36.83, -122.13, [(2.0, 18.0, 33.7, 1, 1)] * 4)   # future: left out
    + rows(660, '2026-12-10T18:50:00Z', 35.2, -121.1, [(2.0, 17.0, 33.6, 1, 1)] * 4))    # outside Monterey


def test_index_url_is_shared_within_the_hour_and_filters_overlap_and_age():
    url = parsers.glider_index_url(NOW, 24)
    assert url == parsers.glider_index_url(NOW + timedelta(minutes=59), 24)
    assert url.startswith('https://gliders.ioos.us/erddap/tabledap/allDatasets.csv?datasetID,')
    assert 'maxTime%3E=2026-12-09T21:00:00Z' in url
    found = parsers.glider_deployments(INDEX, MONTEREY, NOW, 24)
    assert [d for d, _ in found] == ['sp999-later', 'sp055-20260930T1713']  # newest first
    assert parsers.glider_deployments(INDEX, {'latitude': [40, 41], 'longitude': [-125, -124]}, NOW, 24) == []
    with pytest.raises(ValueError, match='index columns changed'):
        parsers.glider_deployments(INDEX.replace('maxTime', 'max_time'), MONTEREY, NOW, 24)


def test_rows_url_reads_twelve_hours_back_from_the_newest_profile():
    url = parsers.glider_rows_url('sp055-20260930T1713', datetime(2026, 12, 10, 18, 34, 45, tzinfo=timezone.utc))
    assert url == ('https://gliders.ioos.us/erddap/tabledap/sp055-20260930T1713.csv?' + ','.join(parsers.GLIDER_COLUMNS)
                   + '&time%3E=2026-12-10T06:34:45Z')


def test_profile_keeps_the_newest_full_profile_inside_the_region_with_qc_and_levels():
    p = parsers.glider_profile(SPRAY, 'sp055', MONTEREY, NOW)
    assert (p['profile_id'], p['profile_time'], p['surface_temperature_c'], p['surface_depth_m'], p['max_depth_m'],
            p['kept_temperature_readings']) == ('657', '2026-12-10T17:36:00Z', 18.632, 2.3, 112.1, 6)
    levels = {lv['depth_m']: lv for lv in p['levels']}
    assert (levels[10]['temperature_c'], levels[10]['temperature_c_depth_m'], levels[10]['temperature_c_qc']) == (18.601, 9.0, 'pass')
    assert levels[25]['salinity_psu'] == 33.7
    assert (levels[50]['temperature_c'], levels[50]['salinity_psu']) == (18.2, None)  # salinity flagged suspect: left out
    assert (levels[100]['temperature_c'], levels[100]['temperature_c_depth_m']) == (16.9, 103.0)  # 98 m flagged
    assert levels[200] == {'depth_m': 200, 'temperature_c': None, 'temperature_c_qc': None, 'temperature_c_depth_m': None,
                           'salinity_psu': None, 'salinity_psu_qc': None, 'salinity_psu_depth_m': None}  # never 0
    assert parsers.glider_profile(SPRAY, 'sp055', MORRO, NOW)['profile_id'] == '660'
    assert parsers.glider_profile(SPRAY, 'sp055', {'latitude': [40, 41], 'longitude': [-125, -124]}, NOW) is None


def test_profile_accepts_slocum_units_and_refuses_changed_units_or_columns():
    slocum = HEAD + SLOCUM_UNITS + rows(147, '2026-12-10T09:53:09Z', 32.70, -117.82, [
        (1.0, 21.9, 34.17, 1, 1), (12.0, 21.5, 34.1, 2, 2), (30.0, 20.0, 34.0, 'NaN', 'NaN'), (48.0, 19.0, 34.0, 1, 1)])
    p = parsers.glider_profile(slocum, 'calanus', {'latitude': [32.5, 33], 'longitude': [-118, -117]}, NOW)
    assert (p['kept_temperature_readings'], {lv['depth_m']: lv['temperature_c_qc'] for lv in p['levels']}[10]) == (3, 'not evaluated')
    with pytest.raises(ValueError, match='units changed'):
        parsers.glider_profile(slocum.replace('degrees_C', 'K'), 'calanus', MONTEREY, NOW)
    with pytest.raises(ValueError, match='columns changed'):
        parsers.glider_profile(slocum.replace('qartod_salinity_primary_flag', 'salinity_qc'), 'calanus', MONTEREY, NOW)


class FakeClient:
    def __init__(self, replies):
        self.replies, self.requests, self.urls = replies, [], []

    def get(self, url, as_json=False):
        self.urls.append(url)
        reply = next(v for k, v in self.replies.items() if k in url)
        if isinstance(reply, Exception):
            raise reply
        return reply


def run(bounds, replies):
    client = FakeClient(replies)
    result = collect.source('gliders', 'IOOS gliders', 'glider', 'u', collect.GLIDER_MAX_AGE,
                            collect.glider_loader(bounds, NOW), NOW, client_factory=lambda _n: client)
    return result, client


def test_job_reads_each_overlapping_glider_and_keeps_one_failure_apart():
    result, client = run(MONTEREY, {'allDatasets': INDEX, 'sp055-': SPRAY, 'sp999-later': ValueError('boom')})
    assert result['status'] == 'ok'
    data = result['data']
    assert [g['dataset'] for g in data['gliders']] == ['sp055-20260930T1713']
    assert data['sample_at'] == '2026-12-10T17:36:00Z'
    assert data['skipped'] == [{'dataset': 'sp999-later', 'reason': 'ValueError: boom'}]
    assert data['units']['temperature_c'] == 'degree_C'
    assert len(client.urls) == 3


REPEATED_DEPTH = HEAD + SPRAY_UNITS + rows(700, '2026-12-10T19:10:00Z', 36.84, -122.12, [
    (2.0, 18.4, 33.70, 1, 1), (2.0, 18.6, 33.68, 1, 1), (10.0, 18.1, 33.72, 1, 1), (10.0, 18.3, 33.71, 2, 2),
    (25.0, 17.9, 33.75, 1, 1)])  # two valid samples at 2 m and at 10 m with different readings


def test_profile_with_repeated_depth_and_different_readings_is_kept():
    p = parsers.glider_profile(REPEATED_DEPTH, 'sp055', MONTEREY, NOW)
    assert (p['profile_id'], p['kept_temperature_readings'], p['surface_depth_m']) == ('700', 5, 2.0)
    assert p['surface_temperature_c'] == 18.4  # the first of the tied shallowest rows, in file order
    levels = {lv['depth_m']: lv for lv in p['levels']}
    assert (levels[10]['temperature_c_depth_m'], levels[25]['temperature_c']) == (10.0, 17.9)
    assert (levels[10]['temperature_c'], levels[10]['temperature_c_qc']) == (18.1, 'pass')  # tie: first in file order
    result, client = run(MONTEREY, {'allDatasets': INDEX, 'sp055-': REPEATED_DEPTH, 'sp999-later': HEAD + SPRAY_UNITS})
    assert result['status'] == 'ok'
    assert [(g['dataset'], g['profile_id']) for g in result['data']['gliders']] == [('sp055-20260930T1713', '700')]
    assert [s['dataset'] for s in result['data']['skipped']] == ['sp999-later']  # no profile there, not a crash


def test_job_with_no_glider_in_the_region_is_missing_never_zero():
    result, client = run({'latitude': [40, 41], 'longitude': [-125, -124]}, {'allDatasets': INDEX})
    assert (result['status'], result['data']['gliders'], result['data']['sample_at']) == ('missing', [], None)
    assert len(client.urls) == 1
    result, _ = run(MORRO, {'allDatasets': INDEX, 'sp055-': HEAD + SPRAY_UNITS, 'sp999-later': HEAD + SPRAY_UNITS})
    assert result['status'] == 'missing'
    assert {s['reason'] for s in result['data']['skipped']} == {'no profile with readings inside the region'}
    assert degraded_sources({'sources': {'gliders': result}}) == []  # the hourly check: not an outage


def test_an_empty_region_whose_glider_reads_failed_is_a_failed_read():
    # The other glider had no profile here, so the one that could not be read may be the one in the region.
    result, _ = run(MONTEREY, {'allDatasets': INDEX, 'sp055-': HEAD + SPRAY_UNITS, 'sp999-later': ValueError('boom')})
    assert (result['status'], result['data']) == ('failed', None)
    assert 'sp999-later' in result['issue'] and 'boom' in result['issue']
    assert [row['status'] for row in degraded_sources({'sources': {'gliders': result}})] == ['failed']


@pytest.mark.parametrize('region', ['santa-cruz-monterey-bay', 'crescent-city'])
def test_every_region_gets_the_gliders_job_on_the_polite_session(monkeypatch, region):
    seen = {}

    def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
        seen[ident] = (kind, max_age, client_factory)
        return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': '2026-12-10T21:00:00Z',
                'max_age_hours': max_age, 'status': 'ok', 'data': {}, 'requests': []}

    original = collect.settings
    monkeypatch.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
    monkeypatch.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
    monkeypatch.setattr(collect, 'source', fake_source)
    collect.collect(NOW, region_id=region)
    kind, max_age, factory = seen['gliders']
    assert (kind, max_age) == ('glider', 24)
    assert factory(NOW).session is erddap_polite.default_session()
    assert 'gliders.ioos.us' in erddap_polite.HOSTS
