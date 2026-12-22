"""The CoastWatch ERDDAP batch (registry D0001 MUR SST, D0005 ACSPO, D0006 GOES-West, D0009 MUR fronts, D0177 sardine
habitat, D0044 VIIRS chlorophyll anomaly) in the daily feed (spec fb-feed-intake-erddap-1210, AGE-2685): every region
reads each through the polite ERDDAP session; ACSPO/GOES cells keep SST and fronts only at quality level 5, MUR SST only
on open sea; missing stays null, never 0. Offline: replies shaped as the live 2026-12-10 reads."""
from datetime import datetime, timezone

import pytest

from skippercast.pipeline import collect, erddap_polite

NOW = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc)
STAMP = '2026-12-10T15:00:00Z'
HOUR = '2026-12-10T13:00:00Z'
BOUNDS = {'latitude': [34.95, 35.85], 'longitude': [-121.95, -120.55]}


def meta(variables, attrs, lat_spacing='-0.02'):
    rows = [['attribute', 'NC_GLOBAL', 'time_coverage_end', 'String', HOUR],
            ['attribute', 'NC_GLOBAL', 'title', 'String', 'Sea-Surface Temperature, Fronts, NOAA GOES-West (G-18), Hourly'],
            ['attribute', 'NC_GLOBAL', 'license', 'String', 'GHRSST protocol describes data use as free and open'],
            ['dimension', 'time', '', 'double', 'nValues=39341, evenlySpaced=false'],
            ['dimension', 'latitude', '', 'float', f'nValues=9000, evenlySpaced=true, averageSpacing={lat_spacing}'],
            ['dimension', 'longitude', '', 'float', 'nValues=18000, evenlySpaced=true, averageSpacing=0.02']]
    for v in variables:
        rows.append(['variable', v, '', 'float', 'time, latitude, longitude'])
        rows += [['attribute', v, k, 'String', val] for k, val in attrs.get(v, {}).items()]
    return {'table': {'columnNames': ['Row Type', 'Variable Name', 'Attribute Name', 'Data Type', 'Value'], 'rows': rows}}


def grid(variables, units, cells):
    return {'table': {'columnNames': ['time', 'latitude', 'longitude', *variables],
                      'columnUnits': ['UTC', 'degrees_north', 'degrees_east', *units],
                      'rows': [[HOUR, 35.85 - 0.04 * i, -121.95, *c] for i, c in enumerate(cells)]}}


class FakeClient:
    def __init__(self, replies):
        self.replies, self.requests, self.urls = replies, [], []

    def get(self, url, as_json=False):
        self.urls.append(url)
        return self.replies['info' if '/info/' in url else 'grid']


def run(ident, replies):
    title, max_age, config = collect.ERDDAP_BATCH[ident]
    client = FakeClient(replies)
    loader = collect.grid_loader(ident, BOUNDS, config)
    return collect.source(ident, title, ident, 'u', max_age, loader, NOW, client_factory=lambda _n: client), client


GOES_VARS = ['sea_surface_temperature', 'sst_front_position', 'quality_level']
GOES_ATTRS = {'sea_surface_temperature': {'units': 'degree_C', '_FillValue': '-327.68'},
              'sst_front_position': {'_FillValue': '-128', 'valid_min': '0', 'valid_max': '1'},
              'quality_level': {'_FillValue': '-128', 'valid_min': '0', 'valid_max': '5'}}


def test_goes_keeps_sst_and_fronts_only_at_quality_5():
    cells = [[18.36, 0, 5], [19.2, 1, 5], [17.0, 1, 4], [None, None, 0], [-327.68, -128, -128]]
    result, client = run('goes-sst', {'info': meta(GOES_VARS, GOES_ATTRS), 'grid': grid(GOES_VARS, ['degree_C', None, None], cells)})
    assert result['status'] == 'ok'
    data = result['data']
    assert (data['sample_at'], data['valid_cells'], data['total_cells']) == (HOUR, 2, 5)
    assert [(s['sea_surface_temperature'], s['sst_front_position']) for s in data['samples']] == \
        [(18.36, 0), (19.2, 1), (None, None), (None, None), (None, None)]  # quality 4, cloud and fill: null, never 0
    assert client.urls[0] == 'https://coastwatch.pfeg.noaa.gov/erddap/info/goes_west/index.json'
    assert client.urls[1].startswith('https://coastwatch.pfeg.noaa.gov/erddap/griddap/goes_west.json?sea_surface_temperature'
                                     '%5B(2026-12-10T13:00:00Z)%5D%5B(35.85):2:(34.95)%5D')  # descending latitude, 0.04 degree


def test_acspo_reads_coastwatch_noaa_directly_and_changed_units_fail():
    result, client = run('acspo-sst', {'info': meta(GOES_VARS, GOES_ATTRS), 'grid': grid(GOES_VARS, ['kelvin', None, None], [[290.0, 0, 5]])})
    assert result['status'] == 'failed' and 'units' in result['issue']
    assert client.urls[0] == 'https://coastwatch.noaa.gov/erddap/info/noaacwLEOACSPOSSTL3SnrtCDaily/index.json'


def test_mur_sst_only_on_open_sea():
    variables = ['analysed_sst', 'analysis_error', 'mask']
    attrs = {'analysed_sst': {'units': 'degree_C', '_FillValue': '-7.768'}, 'analysis_error': {'units': 'degree_C', '_FillValue': '-327.68'},
             'mask': {'_FillValue': '-128'}}
    cells = [[18.464, .38, 1], [18.9, .37, 2], [None, -327.68, -128]]
    result, _ = run('mur-sst', {'info': meta(variables, attrs, '0.01'), 'grid': grid(variables, ['degree_C', 'degree_C', None], cells)})
    assert result['status'] == 'ok'
    assert [s['analysed_sst'] for s in result['data']['samples']] == [18.464, None, None]  # land and fill out
    assert [s['analysis_error'] for s in result['data']['samples']] == [.38, .37, None]


def test_sardine_habitat_probability_zero_kept_fill_null():
    variables = ['potential_habitat_probability']
    attrs = {'potential_habitat_probability': {'units': '1', '_FillValue': '-999.0'}}
    result, _ = run('sardine-habitat', {'info': meta(variables, attrs, '0.025'),
                                        'grid': grid(variables, ['1'], [[0.12482], [0.0], [-999.0]])})
    assert result['status'] == 'ok'
    assert [s['potential_habitat_probability'] for s in result['data']['samples']] == [0.12482, 0.0, None]


def test_chl_anomaly_keeps_signed_values_and_drops_fill_and_out_of_range():
    variables = ['chlor_a_diff']
    attrs = {'chlor_a_diff': {'units': 'mg m^-3', '_FillValue': '-999.0', 'valid_min': '-20.0', 'valid_max': '20.0'}}
    info = meta(variables, attrs, '-0.0208')
    info['table']['rows'] = [r if r[0] != 'variable' else [*r[:4], 'time, altitude, latitude, longitude']
                             for r in info['table']['rows']]  # as served: a one-value altitude axis
    info['table']['rows'].append(['dimension', 'altitude', '', 'double', 'nValues=1, onlyValue=0.0'])
    result, client = run('chl-anomaly', {'info': info,
                                         'grid': grid(variables, ['mg m^-3'], [[-0.412], [0.0], [1.25], [-999.0], [35.0]])})
    assert result['status'] == 'ok'
    assert [s['chlor_a_diff'] for s in result['data']['samples']] == [-0.412, 0.0, 1.25, None, None]
    assert (result['data']['valid_cells'], result['data']['total_cells']) == (3, 5)
    assert client.urls[0] == 'https://coastwatch.noaa.gov/erddap/info/noaacwN20VIIRSchlanomdifDaily/index.json'
    assert client.urls[1].startswith('https://coastwatch.noaa.gov/erddap/griddap/noaacwN20VIIRSchlanomdifDaily.json?'
                                     'chlor_a_diff%5B(2026-12-10T13:00:00Z)%5D%5B0%5D%5B(35.85):2:(34.95)%5D')
    changed, _ = run('chl-anomaly', {'info': meta(variables, attrs), 'grid': grid(variables, ['mg m-3'], [[0.1]])})
    assert changed['status'] == 'failed' and 'units' in changed['issue']


SEEN = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    SEEN[ident] = (kind, max_age, url, client_factory)
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP, 'data_retrieved_at': STAMP}


@pytest.mark.parametrize('region', ['morro-bay', 'southern-california'])
def test_every_daily_region_reads_the_batch_through_the_polite_session(monkeypatch, region):
    original = collect.settings
    SEEN.clear()
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)  # no GIS packages in the core leg
        mp.setattr(collect, 'source', fake_source)
        collect.collect(NOW, region_id=region)
    got = {k: SEEN[k][:3] for k in collect.ERDDAP_BATCH}
    assert got == {
        'mur-sst': ('mur-sst', 72, 'https://coastwatch.pfeg.noaa.gov/erddap/info/jplMURSST41/index.html'),
        'acspo-sst': ('acspo-sst', 72, 'https://coastwatch.noaa.gov/erddap/info/noaacwLEOACSPOSSTL3SnrtCDaily/index.html'),
        'goes-sst': ('goes-sst', 12, 'https://coastwatch.pfeg.noaa.gov/erddap/info/goes_west/index.html'),
        'mur-fronts': ('mur-fronts', 120, 'https://coastwatch.pfeg.noaa.gov/erddap/info/erdMurFront41USWest/index.html'),
        'sardine-habitat': ('sardine-habitat', 96, 'https://coastwatch.pfeg.noaa.gov/erddap/info/sardine_habitat_modis_v2/index.html'),
        'chl-anomaly': ('chl-anomaly', 120, 'https://coastwatch.noaa.gov/erddap/info/noaacwN20VIIRSchlanomdifDaily/index.html'),
    }
    assert all(SEEN[k][3](NOW).session is erddap_polite.default_session() for k in collect.ERDDAP_BATCH)
    assert all(erddap_polite.robots_exempt(SEEN[k][2]) for k in collect.ERDDAP_BATCH)  # only approved ERDDAP hosts
