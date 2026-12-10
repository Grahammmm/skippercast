"""Fish Brain feed intake (AGE-2170): the daily feed reads NOAA HRRR 3 km wind (D0090) from NOMADS grib-filter subsets,
once per run for every region, at each region's forecast points under its own kind. The wind is turned from the HRRR
grid to true north; a changed product, error page or point outside the grid read fails; a step not posted yet makes
the job read the previous cycle. A point whose nearest cell is land reads the nearest sea cell (HRRR land cover).
Fixtures: real NOMADS subsets of the 2026-12-09 18Z run (f00, f03, with LAND) around Morro Bay."""
from datetime import datetime, timezone
import json
import math
from urllib.parse import parse_qs, urlsplit

import pytest

from skippercast import http
from skippercast.forecast.ensemble import split_messages
from skippercast.pipeline import collect, parsers
from skippercast.util.units import KT_PER_MS
from tests._support import FIXTURES

eccodes = pytest.importorskip('eccodes')

CYCLE = datetime(2026, 12, 9, 18, tzinfo=timezone.utc)
NOW = datetime(2026, 12, 9, 20, 30, tzinfo=timezone.utc)
F00 = (FIXTURES / 'hrrr' / 'morro-20261209t18z-f00.grib2').read_bytes()
F03 = (FIXTURES / 'hrrr' / 'morro-20261209t18z-f03.grib2').read_bytes()
POINTS = [('Point Estero', 35.45, -121.02), ('Estero Bay', 35.36, -120.94), ('Offshore central', 35.3, -121.5)]
FIXTURE = FIXTURES / 'advisor' / 'hrrr-wind-morro.json'


@pytest.fixture(autouse=True)
def fresh_reads():
    collect._HRRR_READS.clear()
    yield
    collect._HRRR_READS.clear()


def raw_grid_wind(blob, lat, lon):
    """u, v (grid-relative, m/s) and the cell longitude at the nearest cell, read directly with eccodes."""
    found, cell = {}, None
    for message in split_messages(blob):
        h = eccodes.codes_new_from_message(message)
        try:
            lats = eccodes.codes_get_array(h, 'latitudes')
            lons = [(x + 180) % 360 - 180 for x in eccodes.codes_get_array(h, 'longitudes')]
            i = min(range(len(lats)), key=lambda k: (lats[k] - lat) ** 2 + ((lons[k] - lon) * math.cos(math.radians(lat))) ** 2)
            found[eccodes.codes_get(h, 'shortName')], cell = eccodes.codes_get_values(h)[i], lons[i]
        finally:
            eccodes.codes_release(h)
    return found['10u'], found['10v'], cell


def test_each_point_reads_its_nearest_cell_with_wind_turned_to_true_north():
    r = parsers.hrrr_wind({0: F00, 3: F03}, CYCLE, POINTS)
    assert (r['cycle'], r['sample_at'], r['valid_through'], r['steps']) == ('2026-12-09T18:00:00Z', '2026-12-09T18:00:00Z', '2026-12-09T21:00:00Z', [0, 3])
    assert r['units'] == {'wind_kn': 'kn', 'gust_kn': 'kn', 'wind_from_deg': 'degrees from, true'}
    for (name, lat, lon), p in zip(POINTS, r['points']):
        assert (p['name'], p['latitude'], p['longitude'], p['cell']) == (name, lat, lon, 'sea') and p['distance_km'] <= 3
        assert [h['time'] for h in p['hours']] == ['2026-12-09T18:00:00Z', '2026-12-09T21:00:00Z']
        for blob, h in zip((F00, F03), p['hours']):
            u, v, cell = raw_grid_wind(blob, lat, lon)
            # Speed is the same either way; the direction moves by the grid's turn there: cone (sin 38.5) x (lon - 262.5).
            assert h['wind_kn'] == round(math.hypot(u, v) * KT_PER_MS, 1)
            turn = math.sin(math.radians(38.5)) * (cell + 97.5)
            grid_from = math.degrees(math.atan2(-u, -v)) % 360
            assert abs((h['wind_from_deg'] - grid_from - turn + 180) % 360 - 180) <= 0.6
            assert h['gust_kn'] is not None and h['gust_kn'] >= 0
    # At Morro Bay the turn is about -14.6 degrees (west of the grid's 97.5 W orientation).
    assert -15 < math.sin(math.radians(38.5)) * (r['points'][0]['grid_longitude'] + 97.5) < -14
    json.dumps(r, allow_nan=False)


def test_a_point_on_land_reads_the_nearest_sea_cell_and_one_far_inland_stays_marked_land():
    # Los Osos: its nearest cell (0.3 km) is land; the nearest sea cell (Morro Bay estuary mouth) is 4.4 km away.
    # Paso Robles: no sea cell within 10 km, so it keeps its nearest cell and says land.
    r = parsers.hrrr_wind({0: F00, 3: F03}, CYCLE, [('Los Osos', 35.31, -120.83), ('Paso Robles', 35.63, -120.69)])
    shore, inland = r['points']
    assert (shore['cell'], shore['grid_latitude'], shore['grid_longitude'], shore['distance_km']) == ('sea', 35.3323, -120.87, 4.39)
    for blob, h in zip((F00, F03), shore['hours']):
        u, v, _ = raw_grid_wind(blob, shore['grid_latitude'], shore['grid_longitude'])
        assert h['wind_kn'] == round(math.hypot(u, v) * KT_PER_MS, 1)
    assert (inland['cell'], inland['distance_km']) == ('land', 1.01)
    assert all(h['wind_kn'] is not None for h in inland['hours'])


def without(blob, name):
    keep = []
    for m in split_messages(blob):
        h = eccodes.codes_new_from_message(m)
        try:
            if eccodes.codes_get(h, 'shortName') != name:
                keep.append(m)
        finally:
            eccodes.codes_release(h)
    return b''.join(keep)


@pytest.mark.parametrize('files, cycle, points, error', [
    ({0: b'<!doctype html><title>Request for Future Data</title>'}, CYCLE, POINTS, 'Expected GRIB2'),
    ({0: F00}, datetime(2026, 12, 9, 12, tzinfo=timezone.utc), POINTS, 'not from the requested cycle'),
    ({3: F00}, CYCLE, POINTS, 'not from the requested cycle and step'),
    ({0: without(F00, 'gust')}, CYCLE, POINTS, 'lacks gust'),
    ({0: without(F00, 'lsm')}, CYCLE, POINTS, 'lacks lsm'),
    ({0: F00 + split_messages(F00)[1]}, CYCLE, POINTS, 'unexpected or repeated'),
    ({0: F00}, CYCLE, [('Cape Mendocino', 40.4, -124.5)], 'outside the HRRR grid read'),
    ({}, CYCLE, POINTS, 'No HRRR forecast step'),
])
def test_a_changed_product_error_page_or_point_outside_fails(files, cycle, points, error):
    with pytest.raises(ValueError, match=error):
        parsers.hrrr_wind(files, cycle, points)


class GribClient:
    """Serves the fixtures for the 18Z run; any other run or step is not posted yet (NOMADS answers 403)."""
    urls = []
    posted = {('20261209', '18', 0): F00, ('20261209', '18', 3): F03}

    def __init__(self, _now=None):
        self.requests = []

    def get(self, url, as_json=False, as_binary=False):
        assert as_binary and url.startswith(collect.HRRR_FILTER + '?')
        GribClient.urls.append(url)
        q = {k: v[0] for k, v in parse_qs(urlsplit(url).query, keep_blank_values=True).items()}
        assert {k: float(q[k]) for k in collect.HRRR_BOX} == collect.HRRR_BOX and q['subregion'] == ''
        assert all(q[k] == 'on' for k in ('var_UGRD', 'var_VGRD', 'var_GUST', 'var_LAND', 'lev_10_m_above_ground', 'lev_surface'))
        key = (q['dir'][6:14], q['file'][6:8], int(q['file'][-8:-6]))
        if key not in GribClient.posted:
            raise http.HTTPStatusError('HTTP 403', 403)
        return GribClient.posted[key]


def test_newest_run_not_posted_reads_the_previous_one_once_for_every_region(monkeypatch):
    monkeypatch.setattr(collect, 'HRRR_STEPS', (0, 3))
    GribClient.urls = []
    later = datetime(2026, 12, 10, 1, 30, tzinfo=timezone.utc)  # newest synoptic run 00Z is not posted yet
    cycle, files, receipts = collect.hrrr_files(GribClient(), later)
    assert cycle == CYCLE and files == {0: F00, 3: F03}
    # The last step of 00Z first (refused), then 18Z's last step, then its other step.
    assert [(parse_qs(urlsplit(u).query)['file'][0]) for u in GribClient.urls] == [
        'hrrr.t00z.wrfsfcf03.grib2', 'hrrr.t18z.wrfsfcf03.grib2', 'hrrr.t18z.wrfsfcf00.grib2']
    assert [(r['step'], r['bytes']) for r in receipts] == [(0, len(F00)), (3, len(F03))]
    # Another region in the same run makes no request.
    assert collect.hrrr_files(GribClient(), later)[0] == CYCLE and len(GribClient.urls) == 3


def test_no_posted_run_fails_once_and_other_regions_get_the_same_reason(monkeypatch):
    monkeypatch.setattr(collect, 'HRRR_STEPS', (0, 3))
    GribClient.urls = []
    early = datetime(2026, 12, 9, 13, tzinfo=timezone.utc)  # 12Z, 06Z and 00Z: none served
    for _ in range(2):
        with pytest.raises(ValueError, match='HRRR read failed: .*No HRRR cycle from 2026-12-09T00Z on'):
            collect.hrrr_files(GribClient(), early)
    assert len(GribClient.urls) == 3


LOADERS = {}


def fake_source(ident, name, kind, url, max_age, loader, now, previous=None, client_factory=None):
    LOADERS[ident] = (name, kind, url, max_age, loader)
    return {'id': ident, 'name': name, 'kind': kind, 'url': url, 'checked_at': '2026-12-09T20:30:00Z', 'max_age_hours': max_age,
            'status': 'ok', 'data': {'sample_at': '2026-12-09T20:30:00Z'}, 'requests': []}


def build(monkeypatch, region):
    original = collect.settings
    with monkeypatch.context() as mp:
        mp.setattr(collect, 'settings', lambda region_id: {**original(region_id), 'report_ports': {}})
        mp.setattr(collect, 'grid_loader', lambda kind, bounds=None, config=None: None)
        mp.setattr(collect, 'source', fake_source)
        return collect.collect(NOW, region_id=region)


def test_morro_bay_daily_job_reads_every_forecast_point_and_matches_the_intake_fixture(monkeypatch):
    """Collector -> intake: the source written here is the fixture tests/test_fish_brain_intake.mjs reads."""
    monkeypatch.setattr(collect, 'HRRR_STEPS', (0, 3))
    LOADERS.clear()
    build(monkeypatch, 'morro-bay')
    name, kind, url, max_age, loader = LOADERS['hrrr-wind']
    assert (kind, url, max_age) == ('hrrr-wind', collect.HRRR_PAGE, 3)
    GribClient.urls = []
    got = collect.source('hrrr-wind', name, kind, url, max_age, loader, NOW, client_factory=GribClient)
    assert (got['status'], got['data']['sample_at']) == ('ok', '2026-12-09T18:00:00Z')
    region = collect.settings('morro-bay')['region']
    assert [p['name'] for p in got['data']['points']] == [p['name'] for p in region['forecast_points']]
    assert all(p['distance_km'] <= 3 and len(p['hours']) == 2 for p in got['data']['points'])
    assert got['data'] == json.loads(FIXTURE.read_text())
    # Past the cycle's last step (here 3 h) the source is stale.
    late = datetime(2026, 12, 9, 21, 30, tzinfo=timezone.utc)
    collect._HRRR_READS.clear()
    assert collect.source('hrrr-wind', name, kind, url, max_age, loader, late, client_factory=GribClient)['status'] == 'stale'


def test_every_region_forecast_point_lies_inside_the_statewide_box(monkeypatch):
    box = collect.HRRR_BOX
    for region_id in ('morro-bay', 'southern-california', 'crescent-city', 'trinidad-klamath'):
        for p in collect.settings(region_id)['region']['forecast_points']:
            assert box['bottomlat'] < p['latitude'] < box['toplat'] and box['leftlon'] < p['longitude'] < box['rightlon'], (region_id, p)


def test_steps_are_hourly_through_the_fishing_day_then_three_hourly_to_48_h():
    """Hourly to 18 h (sea-breeze onset and wind shifts fall between 3-hourly steps), 3-hourly after; 29 reads a day."""
    steps = collect.HRRR_STEPS
    assert steps[:19] == tuple(range(19)) and steps[18:] == tuple(range(18, 49, 3))
    assert len(steps) == len(set(steps)) == 29 and list(steps) == sorted(steps) and steps[-1] == 48
