"""CoastWatch sea level anomaly (registry D0307) in the daily feed (spec fb-feed-intake-erddap-1210, AGE-2685): read
through the polite ERDDAP session, dated by the grid's day, missing cells null (never 0), an all-empty box missing."""
from datetime import datetime, timezone

import pytest

from skippercast.pipeline import collect, erddap_polite

NOW = datetime(2026, 12, 10, 15, 0, tzinfo=timezone.utc)
STAMP = '2026-12-10T15:00:00Z'
DAY = '2026-12-09T00:00:00Z'
BOUNDS = {'latitude': [34.95, 35.7], 'longitude': [-121.95, -120.7]}


def meta(units='m'):
    rows = [['attribute', 'NC_GLOBAL', 'time_coverage_end', 'String', DAY],
            ['attribute', 'NC_GLOBAL', 'title', 'String', 'Sea Surface Height Anomalies, Altimetry, Near Real-Time, Daily'],
            ['attribute', 'NC_GLOBAL', 'license', 'String', 'Data courtesy of NOAA; Generated using AVISO+ products.'],
            ['attribute', 'NC_GLOBAL', 'geospatial_lat_resolution', 'double', '0.25'],
            ['attribute', 'NC_GLOBAL', 'geospatial_lon_resolution', 'double', '0.25'],
            ['dimension', 'time', '', 'double', 'nValues=3577, evenlySpaced=false'],
            ['dimension', 'latitude', '', 'float', 'nValues=720, evenlySpaced=true, averageSpacing=0.25'],
            ['dimension', 'longitude', '', 'float', 'nValues=1440, evenlySpaced=true, averageSpacing=0.25'],
            ['variable', 'sla', '', 'double', 'time, latitude, longitude'],
            ['attribute', 'sla', '_FillValue', 'double', '-3.2767'],
            ['attribute', 'sla', 'units', 'String', units],
            ['attribute', 'sla', 'valid_min', 'double', '-2.0206'], ['attribute', 'sla', 'valid_max', 'double', '1.6249']]
    return {'table': {'columnNames': ['Row Type', 'Variable Name', 'Attribute Name', 'Data Type', 'Value'], 'rows': rows}}


def grid(values, units='m'):
    cells = [[DAY, 35.125 + 0.25 * (i // 2), -121.125 + 0.25 * (i % 2), v] for i, v in enumerate(values)]
    return {'table': {'columnNames': ['time', 'latitude', 'longitude', 'sla'], 'columnUnits': ['UTC', 'degrees_north', 'degrees_east', units],
                      'rows': cells}}


class FakeClient:
    def __init__(self, replies):
        self.replies, self.requests, self.urls = replies, [], []

    def get(self, url, as_json=False):
        self.urls.append(url)
        return self.replies['info' if '/info/' in url else 'grid']


def run(replies, now=NOW):
    loader = collect.grid_loader('ssh-anomaly', BOUNDS, collect.SSH_ANOMALY)
    client = FakeClient(replies)
    return collect.source('ssh-anomaly', 'SSH', 'ssh-anomaly', 'u', 96, loader, now, client_factory=lambda _n: client), client


def test_grid_read_from_coastwatch_erddap_dated_by_its_day():
    result, client = run({'info': meta(), 'grid': grid([0.2376, 0.2563, -3.2767, None])})
    assert result['status'] == 'ok'
    data = result['data']
    assert (data['sample_at'], data['valid_cells'], data['total_cells'], data['units']['sla']) == (DAY, 2, 4, 'm')
    assert [s['sla'] for s in data['samples']] == [0.2376, 0.2563, None, None]  # fill and empty cells null, never 0
    assert client.urls[0] == 'https://coastwatch.noaa.gov/erddap/info/noaacwBLENDEDsshDaily/index.json'
    assert client.urls[1] == ('https://coastwatch.noaa.gov/erddap/griddap/noaacwBLENDEDsshDaily.json?'
                              'sla%5B(2026-12-09T00:00:00Z)%5D%5B(34.95):1:(35.7)%5D%5B(-121.95):1:(-120.7)%5D')


def test_all_empty_box_is_missing_and_old_day_is_stale():
    assert run({'info': meta(), 'grid': grid([None, -3.2767])})[0]['status'] == 'missing'
    late = datetime(2026, 12, 13, 1, tzinfo=timezone.utc)  # 97 h after the grid's day
    assert run({'info': meta(), 'grid': grid([0.3])}, late)[0]['status'] == 'stale'


def test_changed_units_fail():
    result, _ = run({'info': meta(), 'grid': grid([0.3], units='cm')})
    assert result['status'] == 'failed' and 'units' in result['issue']


SEEN = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    SEEN[ident] = (kind, max_age, url, client_factory)
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': STAMP, 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': STAMP}, 'requests': [], 'last_success_at': STAMP, 'data_retrieved_at': STAMP}


@pytest.mark.parametrize('region', ['morro-bay', 'humboldt-bay-cape-mendocino'])
def test_every_daily_region_reads_it_through_the_polite_session(monkeypatch, region):
    original = collect.settings
    SEEN.clear()
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)  # no GIS packages in the core leg
        mp.setattr(collect, 'source', fake_source)
        collect.collect(NOW, region_id=region)
    kind, max_age, url, factory = SEEN['ssh-anomaly']
    assert (kind, max_age, url) == ('ssh-anomaly', 96, 'https://coastwatch.noaa.gov/erddap/info/noaacwBLENDEDsshDaily/index.html')
    assert factory(NOW).session is erddap_polite.default_session()
    batch = set(collect.ERDDAP_BATCH) | {'gliders'}  # the rest of the ERDDAP batch and the gliders read through it too
    assert all(f is None for k, (_k, _m, _u, f) in SEEN.items() if k != 'ssh-anomaly' and k not in batch)  # other jobs keep their client
