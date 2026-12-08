"""Selection keeps each source's own vertical datum; a mix of named datums needs NOAA tide-station evidence."""

import json

import numpy as np
import pytest

from skippercast.relief import select
from tests._support import ROOT
from tests.gis.test_relief_select import fixture, main, normalized, put, raster, read, registry_row, row_for

# Port San Luis lies about 25 km from the Morro Bay fixture box; Seattle is far outside the 100 km limit.
NEAR = dict(id='9412110', name='Port San Luis, CA', lat=35.1689, lon=-120.7542)
FAR = dict(id='9447130', name='Seattle, WA', lat=47.6026, lon=-122.3393)


def station(where, separation):
    return dict(where, epoch='1983-2001', source_url=f'https://example.org/{where["id"]}.json',
                response_sha256='0' * 64, values_m_above_station_datum={'MLLW': 1.0, 'NAVD88': 1.0 + separation})


def build(tmp_path, datums, stations, registry_datums=None):
    region, cache, argv = fixture(tmp_path)
    rows, registry = [], []
    for i, datum in enumerate(datums):
        raw = raster(tmp_path / f'{i}.tif', np.full((2, 2), -5 - i, dtype='float32'))
        twin = normalized(cache, raw, np.full((2, 2), -7, dtype='float32'), np.full((2, 2), 3, dtype='uint8'))
        side = read(twin / 'sidecar.json')
        put(twin / 'sidecar.json', dict(side, vertical_datum=datum))
        rows.append(row_for(raw, f'survey-{i}'))
        extra = {} if registry_datums is None or registry_datums[i] is None else {'vertical_datum': registry_datums[i]}
        registry.append(registry_row(f'survey-{i}', **extra))
    put(region / 'census.json', {'summary': {'region': region.name}, 'files': rows})
    put(tmp_path / 'registry.json', {'sources': registry})
    tidal = put(tmp_path / 'tidal.json', {'schema_version': 1, 'stations': stations})
    return region, [*argv, '--tidal-datums', str(tidal)]


def test_one_named_datum_needs_no_station_and_adds_nothing(tmp_path):
    region, argv = build(tmp_path, ['NAVD88', 'unstated'], [])
    assert main(argv) == 0
    assert 'vertical_datum_mix' not in read(region / 'select/selection.json')


def test_close_datums_select_with_station_evidence_and_no_offset(tmp_path):
    region, argv = build(tmp_path, ['NAVD88', 'MLLW'], [station(NEAR, 0.062), station(FAR, 0.9)])
    assert main(argv) == 0
    sources = read(region / 'select/sources.json')['sources']
    assert sorted(s['vertical_datum'] for s in sources) == ['MLLW', 'NAVD88']
    assert {s['vertical_offset_m'] for s in sources} == {0}
    mix = read(region / 'select/selection.json')['vertical_datum_mix']
    assert mix['datums'] == ['MLLW', 'NAVD88'] and mix['max_separation_m'] == 0.062
    assert [s['id'] for s in mix['stations']] == ['9412110']  # nearest only; the far one is ignored


@pytest.mark.parametrize('stations', [
    pytest.param([station(NEAR, 0.30)], id='datums-too-far-apart'),
    pytest.param([station(FAR, 0.0)], id='no-station-within-100-km'),
    pytest.param([], id='no-station'),
])
def test_unbounded_datum_mix_refuses_the_selection(tmp_path, stations):
    region, argv = build(tmp_path, ['NAVD88', 'MLLW'], stations)
    assert main(argv) == 1
    assert not (region / 'select/sources.json').exists()


def test_unstated_grid_takes_the_registry_datum_and_joins_the_check(tmp_path):
    # The CoNED case: the grid states no datum, the registry records the official NAVD88.
    region, argv = build(tmp_path, ['unstated', 'MLLW'], [station(NEAR, 0.30)], ['NAVD88', None])
    assert main(argv) == 1
    region, argv = build(tmp_path / 'ok', ['unstated', 'MLLW'], [station(NEAR, 0.05)], ['NAVD88', None])
    assert main(argv) == 0
    by_id = {s['source_id']: s['vertical_datum'] for s in read(region / 'select/sources.json')['sources']}
    assert by_id == {'survey-0': 'NAVD88', 'survey-1': 'MLLW'}


def test_grid_datum_that_contradicts_the_registry_skips_that_source(tmp_path):
    region, argv = build(tmp_path, ['MLLW', 'NAVD88'], [], ['NAVD88', None])
    assert main(argv) == 0
    reports = {r['source_id']: r for r in read(region / 'select/selection.json')['files']}
    assert reports['survey-0']['decision'] == 'skipped'
    assert 'differs from the registry' in reports['survey-0']['reason']


def test_catalog_records_coned_south_navd88_and_santa_monica_stations_bound_the_mix():
    registry = {r['id']: r for r in json.loads((ROOT / 'catalog/sources.json').read_text())['sources']}
    assert registry['usgs-coned-ca-8658']['vertical_datum'] == 'NAVD88'
    table = json.loads((ROOT / 'catalog/tidal-datums.json').read_text())
    box = json.loads((ROOT / 'regions/santa-monica-palos-verdes/region.json').read_text())['bounds']
    mix = select.datum_mix([{'vertical_datum': 'MLLW'}, {'vertical_datum': 'NAVD88'}], box, table)
    assert {s['id'] for s in mix['stations']} == {'9410660', '9410840'}  # Los Angeles, Santa Monica
    assert mix['max_separation_m'] <= select.DATUM_SEPARATION_LIMIT_M
