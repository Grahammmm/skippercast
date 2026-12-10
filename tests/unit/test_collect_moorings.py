"""CeNCOOS ERDDAP moorings (registry D0026 Del Mar, D0147 Bodega Marine Laboratory intake) in the daily feed (spec
fb-feed-intake-erddap-1210, AGE-2685): read through the polite ERDDAP session, each variable's newest kept reading per
depth, QARTOD fail/suspect/missing and NaN left out (never 0), a changed contract fails."""
from datetime import datetime, timezone

import pytest

from skippercast.pipeline import collect, erddap_polite, parsers

NOW = datetime(2026, 12, 10, 20, 57, tzinfo=timezone.utc)
STAMP = '2026-12-10T20:57:00Z'
DEL_MAR_HEAD = ('time,z,sea_water_temperature,sea_water_temperature_qc_agg,sea_water_practical_salinity,'
                'sea_water_practical_salinity_qc_agg\nUTC,m,degree_Celsius,,1e-3,\n')
BML_HEAD = ('time,z,sea_water_temperature,sea_water_temperature_qc_agg,sea_water_practical_salinity,'
            'sea_water_practical_salinity_qc_agg,mass_concentration_of_chlorophyll_in_sea_water,'
            'mass_concentration_of_chlorophyll_in_sea_water_qc_agg\nUTC,m,degree_Celsius,,1e-3,,microg.L-1,\n')
# Rows as erddap.cencoos.org served them on 2026-12-10 (position columns not requested).
DEL_MAR = DEL_MAR_HEAD + (
    '2026-12-07T00:00:00Z,-90.0,20.61,2,34.07,2\n2026-12-07T00:00:00Z,0.0,22.05,2,34.2,2\n'
    '2026-12-08T00:00:00Z,-90.0,20.54,2,34.08,2\n2026-12-08T00:00:00Z,-5.0,22.27,2,34.41,2\n'
    '2026-12-08T00:00:00Z,0.0,22.17,2,34.21,2\n')
BML = BML_HEAD + (
    '2026-12-10T19:43:00Z,0.0,NaN,2,NaN,2,0.0892,1\n2026-12-10T19:46:00Z,0.0,16.723,1,33.4948,1,NaN,2\n'
    '2026-12-10T19:53:00Z,0.0,NaN,2,NaN,2,0.0878,1\n2026-12-10T19:56:00Z,0.0,16.7286,1,33.4942,4,NaN,2\n')


class FakeClient:
    def __init__(self, reply):
        self.reply, self.urls, self.requests = reply, [], []

    def get(self, url, as_json=False):
        self.urls.append(url)
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


def run(ident, reply, now=NOW):
    dataset, title, variables, window, max_age = collect.MOORINGS[ident]
    url = parsers.mooring_url(collect.CENCOOS_TABLEDAP + dataset, variables, now, window)
    client = FakeClient(reply)
    result = collect.source(ident, title, 'mooring', 'u', max_age,
                            lambda c: parsers.mooring(c.get(url), dataset, variables, now), now,
                            client_factory=lambda _n: client)
    return result, client


def test_del_mar_profile_keeps_not_evaluated_readings_per_depth_below_the_surface():
    result, client = run('mooring-del-mar', DEL_MAR)
    assert result['status'] == 'ok'
    data = result['data']
    assert data['sample_at'] == '2026-12-08T00:00:00Z' and data['units'] == {'temperature_c': 'degree_Celsius',
                                                                           'salinity_psu': '1e-3'}
    assert [(d['depth_m'], d['temperature_c'], d['salinity_psu'], d['temperature_c_qc']) for d in data['depths']] == [
        (0.0, 22.17, 34.21, 'not evaluated'), (5.0, 22.27, 34.41, 'not evaluated'), (90.0, 20.54, 34.08, 'not evaluated')]
    assert client.urls == ['https://erddap.cencoos.org/erddap/tabledap/del-mar-mooring-1.csv?time,z,sea_water_temperature,'
                           'sea_water_temperature_qc_agg,sea_water_practical_salinity,sea_water_practical_salinity_qc_agg'
                           '&time%3E=2026-12-03T20:00:00Z']


def test_bml_takes_each_variables_newest_kept_reading_and_leaves_failed_or_nan_out():
    result, _ = run('mooring-bml', BML)
    assert result['status'] == 'ok'
    [surface] = result['data']['depths']
    assert surface == {'depth_m': 0.0, 'temperature_c': 16.7286, 'temperature_c_time': '2026-12-10T19:56:00Z',
                       'temperature_c_qc': 'pass',
                       'salinity_psu': 33.4948, 'salinity_psu_time': '2026-12-10T19:46:00Z', 'salinity_psu_qc': 'pass',
                       'chlorophyll_ug_l': 0.0878, 'chlorophyll_ug_l_time': '2026-12-10T19:53:00Z',
                       'chlorophyll_ug_l_qc': 'pass'}  # 19:56 salinity is QARTOD 4 (fail): the 19:46 one stays
    assert result['data']['sample_at'] == '2026-12-10T19:56:00Z'


def test_out_of_range_suspect_and_future_rows_are_left_out_never_zero():
    text = BML_HEAD + ('2026-12-10T19:46:00Z,0.0,99.0,1,33.49,3,-1.0,1\n2026-12-10T19:50:00Z,0.0,16.7,1,NaN,9,NaN,9\n'
                       '2026-12-10T22:00:00Z,0.0,17.5,1,33.5,1,0.1,1\n')
    result, _ = run('mooring-bml', text)
    [surface] = result['data']['depths']
    assert (surface['temperature_c'], surface['salinity_psu'], surface['chlorophyll_ug_l']) == (16.7, None, None)
    assert (surface['salinity_psu_time'], surface['salinity_psu_qc']) == (None, None)
    assert result['data']['future_rows_left_out'] == 1 and result['data']['sample_at'] == '2026-12-10T19:50:00Z'


@pytest.mark.parametrize('text', [
    DEL_MAR.replace('degree_Celsius', 'degree_F'),
    DEL_MAR.replace('sea_water_practical_salinity,', 'salinity,', 1),
    DEL_MAR_HEAD + '2026-12-08T00:00:00Z,0.0,22.17,2\n',
    '',
])
def test_changed_contract_fails(text):
    result, _ = run('mooring-del-mar', text)
    assert result['status'] == 'failed' and result['data'] is None


def test_no_kept_reading_or_read_error_fails_and_old_profile_is_stale():
    flagged = DEL_MAR_HEAD + '2026-12-08T00:00:00Z,0.0,22.17,4,34.21,3\n'
    assert run('mooring-del-mar', flagged)[0]['status'] == 'failed'
    assert run('mooring-del-mar', OSError('HTTP 404'))[0]['status'] == 'failed'
    late = datetime(2026, 12, 13, 1, tzinfo=timezone.utc)  # 121 h after the 12-08 00Z profile, limit 120 h
    assert run('mooring-del-mar', DEL_MAR, late)[0]['status'] == 'stale'


SEEN = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    SEEN[ident] = (kind, max_age, url, client_factory)
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP, 'data_retrieved_at': STAMP}


@pytest.mark.parametrize('region, expected', [
    ('southern-california', {'mooring-del-mar': 120}), ('san-diego', {'mooring-del-mar': 120}),
    ('bodega-point-reyes', {'mooring-bml': 12}), ('morro-bay', {}),
])
def test_only_regions_holding_a_mooring_read_it_through_the_polite_session(monkeypatch, region, expected):
    original = collect.settings
    SEEN.clear()
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)  # no GIS packages in the core leg
        mp.setattr(collect, 'source', fake_source)
        collect.collect(NOW, region_id=region)
    found = {k: v for k, v in SEEN.items() if k.startswith('mooring-')}
    assert {k: v[1] for k, v in found.items()} == expected
    for ident, (kind, _, url, factory) in found.items():
        assert kind == 'mooring' and url == collect.CENCOOS_TABLEDAP + collect.MOORINGS[ident][0] + '.html'
        assert factory(NOW).session is erddap_polite.default_session()
        assert erddap_polite.robots_exempt(url)  # erddap.cencoos.org /erddap/ is inside the owner's yes
    assert set(collect.MOORINGS) == {i for ids in collect.MOORING_REGIONS.values() for i in ids}
