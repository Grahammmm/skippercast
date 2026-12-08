"""A source over the cell limit normalizes as one bounded window of its whole native cells."""
import json
from pathlib import Path

import numpy as np
import pytest
import rasterio
from rasterio.transform import from_origin
from rasterio.warp import transform_bounds
from rasterio.windows import Window

from scripts.relief.region import main as region_main
from skippercast.relief import normalize as norm, normalize_window as nw, receipts
from tests.gis.test_coastal_vr_refinements import make_vr_bag
from tests.gis import test_regular_bag_native_window as bag_fixture  # module import: no re-collected tests
from tests.gis.test_relief_normalize import result_files, tif, values
from tests.gis import test_relief_select as sel  # module import: no re-collected tests
from scripts.build_bathy_tiles import load_native_manifest

pytestmark = pytest.mark.gis


def wgs84(crs, west, south, east, north):
    return ','.join(f'{v:.9f}' for v in transform_bounds(crs, 'EPSG:4326', west, south, east, north))


# The fixture BAG: 6 x 6 cells of 2 m, NAD83 / UTM 11N, upper-left (432000, 3702000).
# A box just inside columns 1-3 and rows 1-4 (3 x 4 = 12 cells).
BOUNDS = wgs84('EPSG:26911', 432002.3, 3701990.3, 432007.7, 3701997.7)


@pytest.fixture
def bag(tmp_path, monkeypatch):
    src = tmp_path / 'H11891_MB_2m_MLLW_2of6.bag'
    bag_fixture.OriginalBagWindowTests._make_original_bag(src, spacing=2)
    monkeypatch.setattr(norm, 'MAX_CELLS', 20)  # 36 source cells: over the limit, as H11891 2m is.
    return src


def test_whole_source_over_the_limit_is_refused_by_normalize(bag, tmp_path):
    result = norm.normalize(bag, tmp_path / 'cache', family='NOAA NOS BAG survey')
    assert result.state == 'failed' and 'source exceeds the cell limit' in result.line()


def test_window_reads_only_the_bounded_native_cells(bag, tmp_path, capsys):
    cache, out = tmp_path / 'cache', tmp_path / 'out'
    args = ['normalize-window', '--source', str(bag), '--bounds', *BOUNDS.split(','), '--family', 'NOAA NOS BAG survey',
            '--cache', str(cache), '--out', str(out), '--region', 'santa-monica-palos-verdes']
    assert region_main(args) == 0, capsys.readouterr()
    receipt = receipts.check(receipts.Region(out, 'santa-monica-palos-verdes'), 'normalize_window').receipt
    assert receipt and receipt['status'] == 'ok'
    target = Path(receipt['target'])
    sha = receipts.sha256_file(bag)
    assert target.parent == cache.resolve() / sha  # the twin select looks for under the original's hash
    sidecar = json.loads((target / 'sidecar.json').read_text())
    assert sidecar['original_sha256'] == sha and sidecar['params']['adapter']['id']
    assert sidecar['source_window'] == dict(col_off=1, row_off=1, width=3, height=4)
    assert sidecar['clip_bounds_wgs84'] == [float(v) for v in BOUNDS.split(',')]
    assert sidecar['source_shape'] == [6, 6] and sidecar['shape'] == [4, 3]
    assert sidecar['crs'] == 'EPSG:26911' and sidecar['resolution_m'] == 2
    assert (sidecar['transform'][2], sidecar['transform'][5]) == (432002.0, 3701998.0)
    assert sidecar['vertical_datum'] == 'MLLW'
    assert [(v['band'], v['role']) for v in sidecar['ignored_bands']] == [(2, 'uncertainty')]
    with rasterio.open(bag) as ds:
        expected = ds.read(1, window=Window(1, 1, 3, 4), masked=True)
    got = values(target / 'grid.tif')
    assert got.shape == (4, 3)
    np.testing.assert_array_equal(got.mask, expected.mask)
    np.testing.assert_allclose(got.compressed(), expected.compressed())
    with rasterio.open(target / 'support.tif') as support:
        classes = support.read(1)
    assert set(np.unique(classes[~got.mask])) == {2} and not classes[got.mask].any()
    assert region_main(args) == 0
    assert 'no work' in capsys.readouterr().out


def test_window_still_over_the_limit_no_overlap_bad_bounds_and_vr_are_refused(bag, tmp_path, monkeypatch):
    cache = tmp_path / 'cache'
    monkeypatch.setattr(norm, 'MAX_CELLS', 11)
    assert 'clipped window exceeds the cell limit' in nw.normalize_window(bag, cache, BOUNDS).line()
    monkeypatch.setattr(norm, 'MAX_CELLS', 20)
    assert 'do not overlap' in nw.normalize_window(bag, cache, '-118.5,33.0,-118.4,33.1').line()
    with pytest.raises(ValueError, match='WGS84 degrees'):
        nw.normalize_window(bag, cache, '-117.7,33.5,-117.8,33.4')
    vr = tmp_path / 'variable.bag'
    make_vr_bag(vr)
    assert 'variable-resolution BAG' in nw.normalize_window(vr, cache, '-179,-89,179,89').line()


def test_geotiff_window_equals_whole_normalize_inside_the_window(tmp_path):
    data = np.arange(64, dtype='float32').reshape(8, 8) - 100
    src = tif(tmp_path / 'dem.tif', data, from_origin(680000, 3930000, 1, 1), 'EPSG:26910',
              units='m', vertical_datum='NAVD88')
    whole, _ = result_files(norm.normalize(src, tmp_path / 'cache'))
    bounds = wgs84('EPSG:26910', 680002.2, 3929993.8, 680005.6, 3929997.1)
    part, sidecar = result_files(nw.normalize_window(src, tmp_path / 'cache', bounds))
    window = sidecar['source_window']
    assert window == dict(col_off=2, row_off=2, width=4, height=5)
    rows = slice(window['row_off'], window['row_off'] + window['height'])
    cols = slice(window['col_off'], window['col_off'] + window['width'])
    np.testing.assert_array_equal(values(part / 'grid.tif'), values(whole / 'grid.tif')[rows, cols])


# select: one original (20 x 20 cells of 1 m at 680000, 3910000, EPSG:32610) shared by regions.
NORTH = (680001.5, 3909991.5, 680008.5, 3909998.5)   # region A: x 1-8, y rows 1-8
SOUTH = (680010.5, 3909981.5, 680017.5, 3909988.5)   # region B: disjoint from A
INSIDE = (680002.5, 3909992.5, 680004.5, 3909994.5)  # region C: inside A's window
ACROSS = (680006.5, 3909986.5, 680012.5, 3909992.5)  # region D: part of A and part of B


def select_region(tmp_path, name, box, cache, raw):
    out, bounds = tmp_path / 'out', [float(v) for v in wgs84(sel.CRS, *box).split(',')]
    config = sel.put(tmp_path / f'{name}.json', {'bounds': bounds})
    labels = sel.put(tmp_path / 'labels.json', {'source_rows': []})
    registry = sel.put(tmp_path / 'registry.json', {'sources': [sel.registry_row('survey')]})
    sel.put(out / name / 'census.json', dict(summary={'region': name}, files=[
        sel.row_for(raw, 'survey', sha256_receipt=receipts.sha256_file(raw))]))
    assert sel.main(['select', '--region', name, '--out', str(out), '--cache', str(cache), '--registry',
                     str(registry), '--provenance', str(labels), '--region-config', str(config)]) == 0
    report = sel.read(out / name / 'select' / 'selection.json')['files'][0]
    native = sel.read(out / name / 'select' / 'native.json')
    if native:
        load_native_manifest(out / name / 'select' / 'native.json')  # the consumer accepts it
    return report, (Path(native[0]['path']) if native else None)


@pytest.fixture
def shared(tmp_path, monkeypatch):
    raw = sel.raster(tmp_path / 'survey.tif', np.full((20, 20), -10, dtype='float32'))
    monkeypatch.setattr(norm, 'MAX_CELLS', 120)  # the 400-cell original is over the limit
    cache = tmp_path / 'norm'
    folders = {}
    for name, box in (('north', NORTH), ('south', SOUTH)):
        target, side = result_files(nw.normalize_window(raw, cache, wgs84(sel.CRS, *box)))
        folders[name] = target
    return raw, cache, folders


def test_select_serves_each_region_its_own_window_of_a_shared_original(shared, tmp_path):
    raw, cache, folders = shared
    for name, box in (('north', NORTH), ('south', SOUTH)):
        report, path = select_region(tmp_path, name, box, cache, raw)
        assert report['decision'] == 'included', report
        assert path == folders[name] / 'grid.tif'
    # A region inside A's window uses it; a region across both windows never gets a partial
    # clip: with no covering twin it falls back to the original GeoTIFF, as before.
    assert select_region(tmp_path, 'inside', INSIDE, cache, raw)[1] == folders['north'] / 'grid.tif'
    assert select_region(tmp_path, 'across', ACROSS, cache, raw)[1] == raw


def test_select_keeps_an_existing_whole_twin_over_windows(shared, tmp_path, monkeypatch):
    raw, cache, folders = shared
    monkeypatch.setattr(norm, 'MAX_CELLS', 100_000_000)
    whole, _ = result_files(norm.normalize(raw, cache))
    for name, box in (('north', NORTH), ('across', ACROSS)):
        report, path = select_region(tmp_path, name, box, cache, raw)
        assert report['decision'] == 'included' and path == whole / 'grid.tif', report


def test_region_twins_rules():
    def side(col, row, width, height):
        return dict(source_window=dict(col_off=col, row_off=row, width=width, height=height),
                    source_shape=[20, 20], source_crs='EPSG:32610',
                    source_transform=list(from_origin(680000, 3910000, 1, 1))[:6])
    north = wgs84(sel.CRS, *NORTH)
    big, small, same = side(0, 0, 12, 12), side(1, 1, 8, 8), side(1, 1, 8, 8)
    assert nw.covers(small, north) and nw.covers(big, north) and not nw.covers(side(2, 1, 8, 8), north)
    assert nw.region_twins([('big', big), ('small', small)], north) == ['small']
    assert nw.region_twins([('small', small), ('same', same)], north) == ['small', 'same']  # still ambiguous
    assert nw.region_twins([('whole', {}), ('small', small)], north) == ['whole']
    assert nw.region_twins([('other', side(10, 10, 8, 8))], north) == []
    assert not nw.covers(dict(small, source_shape='bad'), north)
