"""Fish Brain feed intake (AGE-2170): the daily feed reads each CalHABMAP pier and bay site's newest weekly sample (D0063,
SCCOOS ERDDAP) under its own kind. Not measured (NaN) is None, never 0, and a counted 0 is kept; a changed column or unit
row fails the job; a site whose read fails or that returns two rows is listed, not fatal; past 21 days the source is
stale; regions with no site sampling now get no job."""
from datetime import datetime, timezone
import json
from pathlib import Path

import pytest

from skippercast import http
from skippercast.pipeline import collect, parsers

NOW = datetime(2026, 12, 9, 8, 0, tzinfo=timezone.utc)
STAMP = '2026-12-09T08:00:00Z'
HEAD = ('time,depth,Temp,Avg_Chloro,pDA,tDA,dDA,Pseudo_nitzschia_delicatissima_group,Pseudo_nitzschia_seriata_group,'
        'Alexandrium_spp,Dinophysis_spp\nUTC,m,degree_C,mg/m3,ng/mL,ng/mL,ng/mL,cells/L,cells/L,cells/L,cells/L\n')
# The live replies of 2026-12-09 for the three Morro Bay sites (HAB_QUERY).
LIVE = {
    'CalPolyPier': HEAD + '2026-12-06T17:32:00Z,0.5,18.4,0.6,NaN,NaN,NaN,3731.537,0.0,0.0,0.0\n',
    'MorroBayFrontBay': HEAD + '2026-10-13T18:20:00Z,0.5,18.44,1.18,NaN,NaN,NaN,NaN,NaN,NaN,NaN\n',
    'MorroBayBackBay': HEAD + '2026-10-13T19:04:00Z,0.5,18.78,2.49,NaN,NaN,NaN,4264.614,4797.6904,0.0,0.0\n',
}
URL = 'https://erddap.sccoos.org/erddap/tabledap/HABs-{}.csv?' + parsers.HAB_QUERY


def test_newest_sample_per_site_nan_is_none_and_counted_zero_is_kept():
    r = parsers.hab_sites(LIVE)
    assert r['sample_at'] == '2026-12-06T17:32:00Z' and r['missing_sites'] == [] and r['issues'] == []
    cal = r['sites'][0]
    assert (cal['site'], cal['time'], cal['Temp'], cal['Avg_Chloro']) == ('CalPolyPier', '2026-12-06T17:32:00Z', 18.4, 0.6)
    assert (cal['pDA'], cal['tDA'], cal['dDA']) == (None, None, None)
    assert (cal['Pseudo_nitzschia_delicatissima_group'], cal['Pseudo_nitzschia_seriata_group'], cal['Alexandrium_spp']) == (3731.537, 0.0, 0.0)
    assert r['sites'][1]['Pseudo_nitzschia_delicatissima_group'] is None  # not counted at the front bay that day
    assert r['units']['pDA'] == 'ng/mL' and r['units']['Alexandrium_spp'] == 'cells/L' and 'time' not in r['units']
    assert 'SCCOOS' in r['license'] and not any('latitude' in s or 'longitude' in s for s in r['sites'])
    json.dumps(r, allow_nan=False)


def test_out_of_range_value_is_none_not_clipped():
    r = parsers.hab_sites({'CalPolyPier': LIVE['CalPolyPier'].replace('18.4,0.6', '18.4,-0.6').replace(',0.5,', ',-9,')})
    assert (r['sites'][0]['Avg_Chloro'], r['sites'][0]['depth'], r['sites'][0]['Temp']) == (None, None, 18.4)


def test_failed_read_or_two_rows_is_listed_not_fatal():
    two = LIVE['CalPolyPier'] + '2026-12-06T17:32:00Z,5.0,17.9,0.4,NaN,NaN,NaN,0.0,0.0,0.0,0.0\n'
    r = parsers.hab_sites({'CalPolyPier': two, 'MorroBayFrontBay': http.HTTPStatusError('HTTP 500', 500),
                           'MorroBayBackBay': LIVE['MorroBayBackBay']})
    assert [s['site'] for s in r['sites']] == ['MorroBayBackBay']
    assert r['missing_sites'] == ['CalPolyPier', 'MorroBayFrontBay']
    assert r['issues'] == ['CalPolyPier: 2 rows for its newest sample; withheld', 'MorroBayFrontBay: read failed (HTTPStatusError)']
    with pytest.raises(ValueError, match='No CalHABMAP site'):
        parsers.hab_sites({'CalPolyPier': HEAD, 'MorroBayFrontBay': OSError('timeout')})


@pytest.mark.parametrize('bad', [
    '', 'Error {\n    code=404;\n}\n',
    HEAD.replace('Temp,', 'Temperature,'),  # renamed column
    HEAD.replace('ng/mL,ng/mL,ng/mL', 'ug/g,ng/mL,ng/mL'),  # changed unit
    HEAD.replace(',Dinophysis_spp', ''),  # dropped column
])
def test_changed_columns_or_units_fail(bad):
    with pytest.raises(ValueError, match='changed'):
        parsers.hab_sites({'CalPolyPier': bad + '2026-12-06T17:32:00Z,0.5,18.4,0.6,NaN,NaN,NaN,0.0,0.0,0.0,0.0\n'})


class SiteClient:
    urls = []
    replies = LIVE

    def __init__(self, _now):
        self.requests = []

    def get(self, url, as_json=False):
        SiteClient.urls.append(url)
        site = url.split('HABs-')[1].split('.csv?')[0]
        reply = SiteClient.replies[site]
        if isinstance(reply, BaseException):
            raise reply
        return reply


LOADERS = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    LOADERS[ident] = loader
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP, 'data_retrieved_at': STAMP}


def build(monkeypatch, region):
    original = collect.settings
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
        mp.setattr(collect, 'source', fake_source)
        return collect.collect(NOW, region_id=region)


def test_morro_bay_reads_its_three_sites_once_each_and_a_failed_site_is_listed(monkeypatch):
    LOADERS.clear()
    job = build(monkeypatch, 'morro-bay')['sources']['hab-sampling']
    assert (job['kind'], job['max_age_hours']) == ('hab-sampling', 504)
    SiteClient.urls, SiteClient.replies = [], {**LIVE, 'MorroBayFrontBay': http.HTTPStatusError('HTTP 503', 503)}
    data = LOADERS['hab-sampling'](SiteClient(NOW))
    assert SiteClient.urls == [URL.format(s) for s in ('CalPolyPier', 'MorroBayFrontBay', 'MorroBayBackBay')]
    assert [s['site'] for s in data['sites']] == ['CalPolyPier', 'MorroBayBackBay'] and data['missing_sites'] == ['MorroBayFrontBay']
    SiteClient.replies = LIVE


@pytest.mark.parametrize('region', ['humboldt-bay-cape-mendocino', 'crescent-city'])
def test_region_with_no_site_sampling_now_has_no_job(monkeypatch, region):
    assert 'hab-sampling' not in build(monkeypatch, region)['sources']


def test_source_is_ok_inside_21_days_of_the_newest_sample_and_stale_after():
    loader = lambda c: parsers.hab_sites({s: c.get(URL.format(s)) for s in LIVE})
    ok = collect.source('hab-sampling', 'HABs', 'hab-sampling', URL, 504, loader, NOW, client_factory=SiteClient)
    assert (ok['status'], ok['data']['sample_at']) == ('ok', '2026-12-06T17:32:00Z')
    late = datetime(2026, 12, 27, 18, tzinfo=timezone.utc)  # 21 d 0.5 h after 2026-12-06T17:32Z, no newer sample
    assert collect.source('hab-sampling', 'HABs', 'hab-sampling', URL, 504, loader, late, client_factory=SiteClient)['status'] == 'stale'


# One fresh site and one dated a day ahead: the collected source stays ok on the fresh site, keeps the future one for
# the intake to withhold, and equals the fixture tests/test_fish_brain_intake.mjs feeds to the intake (collector -> door).
FUTURE = {**LIVE, 'MorroBayFrontBay': LIVE['MorroBayFrontBay'].replace('2026-10-13T18:20:00Z', '2026-12-10T08:00:00Z')}
FIXTURE = Path(__file__).resolve().parents[1] / 'fixtures' / 'advisor' / 'hab-sampling-future-site.json'


def test_a_future_dated_site_does_not_make_a_fresh_source_stale(monkeypatch):
    LOADERS.clear()
    build(monkeypatch, 'morro-bay')
    SiteClient.replies = FUTURE
    try:
        got = collect.source('hab-sampling', 'HABs', 'hab-sampling', URL, 504, LOADERS['hab-sampling'], NOW,
                             client_factory=SiteClient)
    finally:
        SiteClient.replies = LIVE
    assert (got['status'], got['data']['sample_at']) == ('ok', '2026-12-06T17:32:00Z')
    assert [(s['site'], s['time']) for s in got['data']['sites']] == [
        ('CalPolyPier', '2026-12-06T17:32:00Z'), ('MorroBayFrontBay', '2026-12-10T08:00:00Z'),
        ('MorroBayBackBay', '2026-10-13T19:04:00Z')]
    assert got['data'] == json.loads(FIXTURE.read_text())


def test_only_future_sites_leave_the_source_stale():
    only = {'MorroBayFrontBay': FUTURE['MorroBayFrontBay']}
    assert parsers.hab_sites(only, NOW)['sample_at'] == '2026-12-10T08:00:00Z'
    loader = lambda c: parsers.hab_sites({s: c.get(URL.format(s)) for s in only}, NOW)
    SiteClient.replies = FUTURE
    try:
        assert collect.source('hab-sampling', 'HABs', 'hab-sampling', URL, 504, loader, NOW, client_factory=SiteClient)['status'] == 'stale'
    finally:
        SiteClient.replies = LIVE
