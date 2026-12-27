"""When NOAA's surface temperature analysis cannot be read, the layer comes from MUR under MUR's own name and time (AGE-5157).

coastwatch.noaa.gov last gave a subset on 2026-12-19 and answered 500 from 12-20; on 12-21 that copy passed 72 hours and all
regions lost the layer. MUR comes from the daily feed's published copy, so CoastWatch has one reader and the owner's limit
of one request per 5 s holds across workflows. Offline: the real run() and the daily collector's real MUR job with the shipped
region and catalog, a fake NOAA read, and a fake ERDDAP server that answers the query it is sent in the shape of the live
2026-12-22 replies."""
from datetime import datetime, timedelta, timezone
import json
import re
from urllib.parse import unquote

import pytest

from skippercast import http
from skippercast.pipeline import collect, habitat_dynamics as habitat
from skippercast.pipeline.sst_fronts import publish_region
from skippercast.platform.contracts import REPO, load_catalogs, load_region

NOW = datetime(2026, 12, 22, 3, 0, tzinfo=timezone.utc)
REGION, SST = 'morro-bay', 'sst-analysis'
MUR_AT = '2026-12-20T09:00:00Z'
DAILY_AT = datetime(2026, 12, 21, 22, 0, tzinfo=timezone.utc)
FEED_URL = 'https://raw.githubusercontent.com/Grahammmm/skippercast/data/regions/morro-bay/latest.json'
ROWS, COLUMNS = 23, 36  # the region's box every 0.04 degrees: 828 cells, as in the live feed
NOAA_NAME = load_catalogs()[1]['noaa-blended-sst']['name']


def metadata(at):
    rows = [['attribute', 'NC_GLOBAL', k, 'String', v] for k, v in
            (('time_coverage_end', at), ('license', 'free to use'), ('geospatial_lat_resolution', '0.01'), ('geospatial_lon_resolution', '0.01'))]
    rows += [['dimension', d, '', 'float', 'nValues=9, evenlySpaced=true, averageSpacing=0.01'] for d in ('time', 'latitude', 'longitude')]
    rows += [['variable', v, '', 'double', 'time, latitude, longitude'] for v in ('analysed_sst', 'analysis_error', 'mask')]
    return {'table': {'columnNames': ['Row Type', 'Variable Name', 'Attribute Name', 'Data Type', 'Value'], 'rows': rows}}


class World:
    """The two providers and the published daily feed. NOAA's newest sample and MUR's; None is a provider that refuses."""
    noaa, mur = '2026-12-18T12:00:00Z', MUR_AT

    def __init__(self, region):
        self.asked, self.region, self.feed = [], region, None

    def daily(self, now, previous=None):
        """The daily job reads MUR from CoastWatch and publishes the region's feed."""
        title, limit, grid = collect.ERDDAP_BATCH['mur-sst']
        west, south, east, north = self.region['bounds']
        client = type('Client', (), {'requests': [], 'get': staticmethod(self.erddap)})
        row = collect.source('mur-sst', title, 'mur-sst', 'https://coastwatch.pfeg.noaa.gov/', limit,
                             collect.grid_loader('mur-sst', {'latitude': [south, north], 'longitude': [west, east]}, grid),
                             now, previous, client_factory=lambda _now: client)
        row.update({k: collect.stamp(now) for k in ('data_retrieved_at', 'last_success_at')} if row['status'] == 'ok' else {})
        self.feed = {'region_id': REGION, 'bounds': self.region['bounds'], 'sources': {'mur-sst': row}}
        return row

    def satellite(self, _client, region, _request, kind):
        if kind != 'sst' or not self.noaa:
            raise OSError('HTTP 500 from coastwatch.noaa.gov')
        west, south, _east, _north = region['bounds']
        rows = {(round(south + i * .05, 5), round(west + j * .05, 5)): {'mask': 1, 'analysed_sst': 15, 'analysis_error': .2} for i in range(4) for j in range(4)}
        return habitat._satellite_layer(rows, [.05, .05], {self.noaa}, 'https://coastwatch.noaa.gov/c', 'noaa', {'attrs': {'NC_GLOBAL': {}}}, kind, region['bounds'])

    def get(self, url, as_json=False, max_bytes=None):
        """All the habitat step may ask for the backup: its own published file. Anything else fails the test."""
        self.asked.append(url)
        assert (url, as_json, max_bytes) == (FEED_URL, True, habitat.DAILY_FEED_BYTES)
        if not self.feed:
            raise OSError('HTTP 404 from raw.githubusercontent.com')
        return json.loads(json.dumps(self.feed))

    def erddap(self, url, as_json=False):
        if not self.mur:
            raise OSError('HTTP 403 from coastwatch.pfeg.noaa.gov')
        if '/info/' in url:
            return metadata(self.mur)
        (south, step, north), (west, _, east) = [[float(n) for n in cut] for cut in re.findall(r'\[\((-?[\d.]+)\):(\d+):\((-?[\d.]+)\)\]', unquote(url))[:2]]
        lats, lons = [[round(a + i * step / 100, 5) for i in range(int(round((b - a) * 100 / step, 6)) + 1)] for a, b in ((south, north), (west, east))]
        # Land in the easternmost column; a 3 °C step between two columns of the sea.
        rows = [[self.mur, y, x, *((None, None, 2) if x == lons[-1] else (14 if x < lons[9] else 17, .38, 1))] for y in lats for x in lons]
        return {'table': {'columnNames': ['time', 'latitude', 'longitude', 'analysed_sst', 'analysis_error', 'mask'],
                          'columnUnits': ['UTC', 'degrees_north', 'degrees_east', 'degree_C', 'degree_C', None], 'rows': rows}}


@pytest.fixture
def world(monkeypatch):
    region = {**load_region(REGION), 'intelligence': {}}  # without the WCOFS forecast
    world, real = World(region), habitat.source

    class Client:
        requests, get = [], staticmethod(world.get)

    def source(*args):
        return real(*args, client_factory=lambda _now: Client())
    monkeypatch.setattr(collect, '_FAILED_SECONDS', {})
    monkeypatch.setattr(habitat, 'source', source)
    monkeypatch.setattr(habitat, 'satellite', world.satellite)
    monkeypatch.setattr(habitat, 'load_region', lambda _ident: region)
    assert world.daily(DAILY_AT)['status'] == 'ok'
    return world


def refresh(world, root, now, previous=None):
    world.asked.clear()
    product = habitat.run(REGION, root, previous, now)
    assert json.loads((root / 'regions' / REGION / 'habitat-dynamics.json').read_text())['layers'] == product['layers']
    return product['layers'].get(SST), product['sources'][SST], product['health']['issues']


def outage(world, tmp_path):
    """NOAA was read once, then refuses; the copy is 87 hours old at NOW, as it was on 2026-12-22."""
    layer, row, _ = refresh(world, tmp_path / 'good', datetime(2026, 12, 19, 12, tzinfo=timezone.utc))
    assert (layer['source_id'], row['name'], world.asked) == ('noaa-blended-sst', NOAA_NAME, [])
    world.noaa = None
    return tmp_path / 'good'


def cells(root, layer):
    return [c for t in layer['tiles'] for c in json.loads((root / 'regions' / REGION / t['path']).read_text())['frames'][0]['cells']]


def test_a_noaa_outage_shows_mur_under_its_own_name_grid_and_time(world, tmp_path):
    layer, row, issues = refresh(world, tmp_path / 'now', NOW, outage(world, tmp_path))
    assert (layer['status'], layer['source_id'], layer['sample_at'], layer['dataset']) == ('ok', 'mur-sst', MUR_AT, 'jplMURSST41')
    assert (row['name'], row['rights']['attribution']) == (habitat.SST_BACKUP_NAME, 'NASA JPL; NOAA CoastWatch')
    assert 'NASA JPL' in row['name'].split(',')[0] and 'NOAA CoastWatch' in row['name'].split(',')[0]  # the part the map shows
    assert row['fallback_for'] == 'noaa-blended-sst' and 'HTTP 500' in row['primary_issue'] and SST not in issues
    assert (layer['resolution_degrees'], layer['native_stride']) == ([.01, .01], 4)
    assert 'Native 0.01° grid spacing, sampled every 0.04°, is not independent' in layer['limitations']
    assert world.asked == [FEED_URL]  # one read of our own file, none of CoastWatch
    assert row['data_retrieved_at'] == '2026-12-21T22:00:00Z'  # when the daily job read it, not when this step did
    # Cells are 0.04 degrees apart, land is left out, and the 3 °C step is measured over the real distance.
    shown = cells(tmp_path / 'now', layer)
    west, south, east, north = world.region['bounds']
    assert len(shown) == layer['valid_cells'] == ROWS * (COLUMNS - 1) and layer['total_cells'] == ROWS * COLUMNS and max(c[1] for c in shown) < east - .03
    step = next(c for c in shown if c[0] == round(south + .4, 5) and c[1] == round(west + .36, 5))
    assert step[4] == pytest.approx(3 / (.08 * 111.195 * .8178), rel=.01) and step[5] == 1


def test_noaa_stays_the_source_while_it_answers_or_its_copy_is_inside_its_limit(world, tmp_path):
    good = outage(world, tmp_path)
    layer, row, _ = refresh(world, tmp_path / 'kept', NOW - timedelta(hours=16), good)  # 71 hours old
    assert (layer['status'], layer['source_id'], row['name'], world.asked) == ('retained', 'noaa-blended-sst', NOAA_NAME, [])
    layer, _, _ = refresh(world, tmp_path / 'mur', NOW, tmp_path / 'kept')
    assert layer['source_id'] == 'mur-sst'
    refresh(world, tmp_path / 'reused', NOW + timedelta(hours=5), tmp_path / 'mur')
    assert world.asked == []  # the same six-hour rule as NOAA's own copy
    world.noaa = '2026-12-21T12:00:00Z'
    layer, row, _ = refresh(world, tmp_path / 'back', NOW + timedelta(hours=7), tmp_path / 'reused')
    assert (layer['source_id'], layer['sample_at'], row['name'], 'fallback_for' in row, world.asked) == ('noaa-blended-sst', world.noaa, NOAA_NAME, False, [])


def test_with_both_providers_down_an_old_copy_keeps_its_name_and_date(world, tmp_path):
    good, published = outage(world, tmp_path), world.feed
    world.feed = None  # the feed cannot be read
    layer, row, issues = refresh(world, tmp_path / 'none', NOW, good)
    assert (layer['status'], layer['source_id'], layer['sample_at'], row['name']) == ('retained', 'noaa-blended-sst', '2026-12-18T12:00:00Z', NOAA_NAME)
    assert SST in issues and 'HTTP 500' in row['issue'] and 'fallback_for' not in row
    world.feed, world.mur = published, None
    assert world.daily(NOW)['status'] == 'failed'  # MUR refused the daily job, which had no earlier copy
    layer, row, _ = refresh(world, tmp_path / 'refused', NOW, good)
    assert (layer['status'], layer['source_id']) == ('retained', 'noaa-blended-sst') and row['requests'] == []
    world.feed = published
    first, _, _ = refresh(world, tmp_path / 'mur', NOW, good)
    world.feed = None
    layer, row, issues = refresh(world, tmp_path / 'later', NOW + timedelta(hours=7), tmp_path / 'mur')
    assert layer == {**first, 'status': 'retained'} and SST in issues
    assert (row['status'], row['source_id'], row['name'], row['fallback_for']) == ('retained', 'mur-sst', habitat.SST_BACKUP_NAME, 'noaa-blended-sst')
    assert 'HTTP 404' in row['issue'] and row['data_retrieved_at'] == first_read(tmp_path / 'mur')
    world.mur = '2026-12-18T09:00:00Z'  # an answer past its own limit is not a rescue
    assert world.daily(DAILY_AT)['status'] == 'stale'
    layer, _, _ = refresh(world, tmp_path / 'old', NOW, good)
    assert (layer['source_id'], layer['status']) == ('noaa-blended-sst', 'retained')


def test_a_copy_the_daily_job_kept_is_judged_by_its_sample_time(world, tmp_path):
    good, first, world.mur = outage(world, tmp_path), world.feed['sources']['mur-sst'], None
    assert world.daily(NOW, first)['status'] == 'retained'
    layer, row, _ = refresh(world, tmp_path / 'kept', NOW, good)
    assert (layer['source_id'], layer['sample_at'], row['data_retrieved_at']) == ('mur-sst', MUR_AT, '2026-12-21T22:00:00Z')
    layer, _, _ = refresh(world, tmp_path / 'late', NOW + timedelta(hours=31), good)  # 73 hours after MUR's sample
    assert layer['source_id'] == 'noaa-blended-sst'


@pytest.mark.parametrize('change', [{'region_id': 'crescent-city'}, {'bounds': [0, 0, 1, 1]}, {'dataset': 'other'},
                                    {'metadata_url': 'https://example.gov/x'}, {'units': {'analysed_sst': 'degree_C'}}])
def test_a_grid_that_is_not_the_reviewed_one_is_refused(world, tmp_path, change):
    good = outage(world, tmp_path)  # the last case is a feed published before the daily job read MUR's error
    for part in (world.feed, world.feed['sources']['mur-sst']['data']):
        part.update({k: v for k, v in change.items() if k in part})
    layer, _, _ = refresh(world, tmp_path / 'now', NOW, good)
    assert (layer['source_id'], layer['status'], world.asked) == ('noaa-blended-sst', 'retained', [FEED_URL])


def test_the_real_client_takes_the_largest_daily_feed_and_other_reads_keep_the_5_mb_limit():
    asked = []

    class Session:
        cache = None

        def get(self, url, max_bytes, **_options):
            asked.append(max_bytes)
            return type('R', (), {'body': b'{"a": 1}', 'receipt': http.Receipt(url=url)})
    client = collect.Client(NOW, session=Session())
    assert client.get(FEED_URL, True, max_bytes=habitat.DAILY_FEED_BYTES) == client.get(FEED_URL, True) == {'a': 1}
    assert asked == [30_000_000, 5_000_000]  # southern-california's feed was 8.1 MB on 2026-12-22


def first_read(root):
    return json.loads((root / 'regions' / REGION / 'habitat-dynamics.json').read_text())['sources'][SST]['data_retrieved_at']


@pytest.mark.parametrize('refusal', ['binding', 'review', 'host'])
def test_only_a_source_reviewed_for_the_region_can_stand_in(world, tmp_path, monkeypatch, refusal):
    good, (schema, catalog) = outage(world, tmp_path), load_catalogs()
    if refusal == 'binding':
        world.region['source_bindings'] = {**world.region['source_bindings'], 'sea-temperature': ['noaa-blended-sst']}
    else:
        catalog = {**catalog, 'mur-sst': {**catalog['mur-sst'], **({'review_status': 'restricted'} if refusal == 'review' else {'allowed_hosts': []})}}
    monkeypatch.setattr(habitat, 'load_catalogs', lambda: (schema, catalog))
    layer, _, _ = refresh(world, tmp_path / 'now', NOW, good)
    assert (layer['source_id'], layer['status'], world.asked) == ('noaa-blended-sst', 'retained', [])


def test_every_region_has_the_backup():
    catalog = load_catalogs()[1]
    for path in sorted((REPO / 'regions').glob('*/region.json')):
        region = load_region(path.parent.name)
        if region['status'] != 'draft':
            assert habitat.sst_backup(region, catalog) is catalog['mur-sst'], region['id']


def test_fronts_from_the_backup_use_its_name_and_its_sample_spacing(world, tmp_path):
    good, health = outage(world, tmp_path), REPO / 'catalog/feed-health.json'
    noaa = publish_region(good / 'regions' / REGION, health, datetime(2026, 12, 19, 12, tzinfo=timezone.utc))
    assert (noaa['product'], noaa['credit']) == ('NOAA Geo-Polar Blended night SST', 'NOAA CoastWatch')
    refresh(world, tmp_path / 'now', NOW, good)
    doc = publish_region(tmp_path / 'now' / 'regions' / REGION, health, NOW)
    assert (doc['product'], doc['credit'], doc['observed_at']) == ('NASA JPL MUR SST via NOAA CoastWatch', 'NASA JPL; NOAA CoastWatch', MUR_AT)
    assert [front['cells'] for front in doc['fronts']] == [ROWS]  # the step above, one cell per row: not "no fronts"
