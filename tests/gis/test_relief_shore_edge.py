"""AGE-2225: the relief edge follows the NOAA ocean polygon, not whole raster cells (synthetic, no region data)."""
import argparse
import json
import math
import shutil

import pytest

from skippercast.relief import receipts, tiles

pytestmark = pytest.mark.gis


def _rgba(np, painted_cols):
    rgba = np.zeros((256, 256, 4), dtype='uint8')
    rgba[:, :painted_cols, 0] = np.arange(painted_cols, dtype='uint8')
    rgba[:, :painted_cols, 1:3] = 90
    rgba[:, :painted_cols, 3] = 255
    return rgba


def test_alpha_is_the_water_fraction_and_fill_closes_the_shore_strip():
    np = pytest.importorskip('numpy')
    pytest.importorskip('scipy')
    rgba = _rgba(np, 100)
    fraction = np.zeros((256, 256), dtype='float32')
    fraction[:, :104] = 1        # NOAA water runs 4 px past the last relief cell...
    fraction[:, 104] = 0.5       # ...with one partial shore pixel
    fraction[:, :10] = 0         # and the relief's own landward cells are land

    out = tiles.shore_edge(rgba, fraction, True, fill_px=8)

    np.testing.assert_array_equal(out[:, :10, 3], 0)            # relief over land is clipped
    np.testing.assert_array_equal(out[:, 10:104, 3], 255)
    np.testing.assert_array_equal(out[:, 104, 3], 128)          # anti-aliased, not a whole cell
    np.testing.assert_array_equal(out[:, 105:, 3], 0)
    # The strip takes the nearest relief colour; the measured pixels keep theirs.
    np.testing.assert_array_equal(out[:, 100:108, :3], np.broadcast_to(rgba[:, 99:100, :3], (256, 8, 3)))
    np.testing.assert_array_equal(out[:, :100, :3], rgba[:, :100, :3])
    np.testing.assert_array_equal(out[:, 108:, :3], 0)          # nothing beyond the fill distance

    # Fill only shows on the mosaic's own water: NOAA water over mosaic land keeps colour, alpha 0.
    evidence = np.ones((256, 256), dtype=bool)
    evidence[:, 102:] = False
    held = tiles.shore_edge(rgba, fraction, True, fill_px=8, evidence=evidence)
    np.testing.assert_array_equal(held[:, :102], out[:, :102])
    np.testing.assert_array_equal(held[:, 102:, 3], 0)
    np.testing.assert_array_equal(held[..., :3], out[..., :3])


def test_no_fill_at_certified_zooms_and_outside_the_clip_region():
    np = pytest.importorskip('numpy')
    pytest.importorskip('scipy')
    rgba = _rgba(np, 100)
    fraction = np.ones((256, 256), dtype='float32')

    clipped = tiles.shore_edge(rgba, fraction, True, fill_px=0)
    np.testing.assert_array_equal(clipped[..., 3] != 0, rgba[..., 3] != 0)
    np.testing.assert_array_equal(clipped, rgba)

    region = np.ones((256, 256), dtype=bool)
    region[128:] = False
    out = tiles.shore_edge(rgba, fraction, region, fill_px=8)
    np.testing.assert_array_equal(out[:128, 100:108, 3], 255)
    np.testing.assert_array_equal(out[128:, 100:, 3], 0)

    empty = np.zeros_like(rgba)
    np.testing.assert_array_equal(tiles.shore_edge(empty, fraction, True, fill_px=8), empty)


def test_water_fraction_supersamples_the_polygon_on_the_tile_grid():
    np = pytest.importorskip('numpy')
    shapely = pytest.importorskip('shapely')
    pytest.importorskip('rasterio')
    builder = tiles._builder()
    z, x, y = 15, 5261, 12907
    transform, _ = builder.tile_grid(z, x, y, pad=0)
    size, res = builder.TILE, transform.a
    left, top = transform.c, transform.f
    bottom = top - size * res
    # Ocean west of a diagonal shore across the tile.
    water = shapely.Polygon([(left - 1e4, bottom - 1e4), (left + 0.3 * size * res, bottom - 1e4),
                             (left + 0.7 * size * res, top + 1e4), (left - 1e4, top + 1e4)])
    shapely.prepare(water)

    frac = tiles.water_fraction(water, z, x, y, builder)

    assert frac.shape == (size, size) and frac.dtype == np.float32
    assert frac[:, :50].min() == 1 and frac[:, -50:].max() == 0
    edge = frac[(frac > 0) & (frac < 1)]
    assert edge.size >= size // 2  # the shore crosses on partial pixels, not whole cells
    np.testing.assert_array_equal(np.rint(edge * 16), edge * 16)  # 4 x 4 samples
    assert abs(frac.mean() - 0.5) < 0.01

    inside = shapely.box(left - 1, bottom - 1, left + size * res + 1, top + 1)
    shapely.prepare(inside)
    assert tiles.water_fraction(inside, z, x, y, builder).min() == 1
    far = shapely.box(0, 0, 1, 1)
    shapely.prepare(far)
    assert tiles.water_fraction(far, z, x, y, builder).max() == 0


def test_shore_band_keeps_relief_the_ocean_polygon_left_out():
    # A harbour the water stage dropped is NOAA land to the clip; only pixels within the band of the
    # ocean polygon are trimmed, and the band is measured across the tile edge.
    np = pytest.importorskip('numpy')
    shapely = pytest.importorskip('shapely')
    pytest.importorskip('rasterio')
    pytest.importorskip('scipy')
    builder = tiles._builder()
    z, x, y = 15, 5261, 12907
    transform, _ = builder.tile_grid(z, x, y, pad=0)
    size, res = builder.TILE, transform.a
    left, top = transform.c, transform.f
    # Ocean ends 5 px WEST of this tile: the tile itself holds no ocean at all.
    water = shapely.box(left - 1e4, top - 2 * size * res, left - 5 * res, top + size * res)
    shapely.prepare(water)

    near = tiles.near_water(water, z, x, y, builder, band_px=20)
    assert tiles.water_fraction(water, z, x, y, builder).max() == 0
    assert near[:, :15].all() and not near[:, 16:].any()   # 5 px gap + 15 px into the tile
    assert not tiles.near_water(shapely.box(0, 0, 1, 1), z, x, y, builder, band_px=20).any()

    rgba = _rgba(np, 100)
    out = tiles.shore_edge(rgba, np.zeros((size, size), dtype='float32'), True, fill_px=8, near=near)
    np.testing.assert_array_equal(out[:, :15, 3], 0)          # shore trim inside the band
    np.testing.assert_array_equal(out[:, 16:], rgba[:, 16:])  # dropped harbour: relief kept, no fill
    np.testing.assert_array_equal(tiles.shore_edge(rgba, np.zeros((size, size)), True, near=True)[..., 3], 0)


def test_read_water_projects_the_reviewed_geojson_and_rejects_an_empty_one(tmp_path):
    pytest.importorskip('shapely')
    pytest.importorskip('pyproj')
    path = tmp_path / 'water.geojson'
    ring = [[-120.9, 35.3], [-120.8, 35.3], [-120.8, 35.4], [-120.9, 35.4], [-120.9, 35.3]]
    path.write_text(json.dumps({'type': 'FeatureCollection', 'features': [
        {'type': 'Feature', 'properties': {'region_id': 'morro-bay'}, 'geometry': {'type': 'Polygon', 'coordinates': [ring]}}]}))
    water = tiles.read_water(path)
    west, south, east, north = water.bounds
    assert water.geom_type == 'Polygon'
    assert -13_459_000 < west < -13_458_000 and 4_190_000 < south < 4_215_000 and east > west and north > south

    path.write_text(json.dumps({'type': 'FeatureCollection', 'features': []}))
    with pytest.raises(receipts.ReceiptError):
        tiles.read_water(path)


def test_water_is_an_optional_stage_argument():
    parser = argparse.ArgumentParser()
    tiles.add_arguments(parser)
    assert parser.parse_args([]).water is None
    assert str(parser.parse_args(['--water', 'w.geojson']).water) == 'w.geojson'


def test_render_with_water_ends_relief_at_the_noaa_shore(tmp_path, monkeypatch):
    # Mosaic land (x < 120 m) as in the land-mask control; NOAA says the shore is a diagonal at
    # x = 150..250 m. With --water no opaque pixel lies on NOAA land and the edge is anti-aliased.
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    pytest.importorskip('scipy')
    from pyproj import Transformer
    from rasterio.errors import NotGeoreferencedWarning
    from rasterio.io import MemoryFile
    from rasterio.warp import transform_bounds
    import warnings

    from skippercast import style
    from skippercast.seafloor.rough_first import read_tiles
    from tests.gis.test_relief_render_tiles import _grid
    from tests.gis.test_relief_stage_adapters import pmtiles_metadata

    monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, '1')
    mosaic = np.full((30, 30), -10, dtype='float32')
    mosaic[:, :12] = 5
    bg = _grid(rio, tmp_path / 'mosaic.tif', mosaic, (0, 300), 10)
    native = _grid(rio, tmp_path / 'native.tif', np.full((420, 420), -1, dtype='float32'), (-60, 360), 1)
    row = dict(id='synthetic', resolution_m=1, path=str(native), max_zoom=15)
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 5, 5, 295, 295, densify_pts=21)
    to_wgs = Transformer.from_crs('EPSG:3310', 'EPSG:4326', always_xy=True)
    ring = [list(to_wgs.transform(px, py)) for px, py in ((150, -500), (2000, -500), (2000, 1000), (250, 1000), (150, -500))]
    path = tmp_path / 'water.geojson'
    path.write_text(json.dumps({'type': 'FeatureCollection', 'features': [
        {'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Polygon', 'coordinates': [ring]}}]}))
    water = tiles.read_water(path)
    builder = tiles._builder()
    baked = style.load().view('baked')

    archives = {}
    for name, shore in (('plain', None), ('shore', water)):
        out = tmp_path / name
        out.mkdir()
        tiles._render(bg, tmp_path / 'native.json', [row], bounds, out, 'synthetic', baked, water=shore)
        archives[name] = (read_tiles((out / 'relief.pmtiles').read_bytes()), pmtiles_metadata(out / 'relief.pmtiles'))
    assert 'shore_edge' not in archives['plain'][1]
    assert archives['shore'][1]['shore_edge']['fill_m'] == tiles.SHORE_FILL_M
    assert archives['shore'][1]['shore_edge']['band_m'] == tiles.SHORE_BAND_M

    def counts(archive):
        partial = land = far = 0
        for (z, x, y), blob in archive.items():
            if z < 14:
                continue
            with warnings.catch_warnings(), MemoryFile(blob, ext='.png') as memory:
                warnings.simplefilter('ignore', NotGeoreferencedWarning)
                with memory.open(driver='PNG') as image:
                    alpha = image.read(4) if image.count == 4 else np.full((image.height, image.width), 255, 'uint8')
            fraction = tiles.water_fraction(water, z, x, y, builder)
            band_px = math.ceil(tiles.SHORE_BAND_M / builder.tile_grid(z, x, y, pad=0)[1])
            near = tiles.near_water(water, z, x, y, builder, band_px)
            land += np.count_nonzero((alpha != 0) & (fraction == 0) & near)
            far += np.count_nonzero((alpha == 255) & (fraction == 0) & ~near)
            partial += np.count_nonzero((alpha > 0) & (alpha < 255))
        return land, far, partial

    plain_land, plain_far, plain_partial = counts(archives['plain'][0])
    assert plain_land > 0 and plain_partial == 0, 'control: whole-cell relief paints over NOAA land'
    land, far, partial = counts(archives['shore'][0])
    assert land == 0 and partial > 0, (land, partial)
    # Beyond the shore band the clip leaves relief as it was (NOAA land there may be a dropped bay).
    assert far == plain_far > 0, (far, plain_far)


def test_shore_fill_never_paints_what_qa_reads_as_land(tmp_path, monkeypatch):
    # Morro build (run 50): NOAA water reaching over mosaic land (> +3 m, e.g. a 10 m cell on the beach)
    # let the 30 m fill paint QA land (land_leak_pct > 0). Run 73: gating the fill on mosaic water left
    # stepped holes on those 10 m cells. Here NOAA water covers mosaic land at x = 50..120 m: the fill
    # now reaches it, and QA's land test with the pinned water (NOAA ocean is not land) still passes.
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    pytest.importorskip('scipy')
    from pyproj import Transformer
    from rasterio.warp import transform_bounds

    from skippercast import style
    from skippercast.relief import qa
    from skippercast.seafloor.rough_first import read_tiles
    from tests.gis.test_relief_render_tiles import _grid

    monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, '1')
    mosaic = np.full((30, 30), -10, dtype='float32')
    mosaic[:, :12] = 5
    bg = _grid(rio, tmp_path / 'mosaic.tif', mosaic, (0, 300), 10)
    native = _grid(rio, tmp_path / 'native.tif', np.full((420, 420), -1, dtype='float32'), (-60, 360), 1)
    row = dict(id='synthetic', resolution_m=1, path=str(native), max_zoom=15)
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 5, 5, 295, 295, densify_pts=21)
    to_wgs = Transformer.from_crs('EPSG:3310', 'EPSG:4326', always_xy=True)
    ring = [list(to_wgs.transform(px, py)) for px, py in ((50, -500), (2000, -500), (2000, 1000), (50, 1000), (50, -500))]
    path = tmp_path / 'water.geojson'
    path.write_text(json.dumps({'type': 'FeatureCollection', 'features': [
        {'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Polygon', 'coordinates': [ring]}}]}))
    water = tiles.read_water(path)
    out = tmp_path / 'shore'
    out.mkdir()
    tiles._render(bg, tmp_path / 'native.json', [row], bounds, out, 'synthetic', style.load().view('baked'),
                  water=water)

    archive = out / 'relief.pmtiles'
    zooms = sorted({z for z, _, _ in read_tiles(archive.read_bytes())})
    release = dict(bounds=bounds, minzoom=zooms[0], maxzoom=zooms[-1])
    with rio.open(bg) as elevation:
        shore, _ = qa._raster_metrics(archive, release, bounds, elevation, elevation, {}, water=water)
        mb01, _ = qa._raster_metrics(archive, release, bounds, elevation, elevation, {})
    assert shore['painted_pixels'] > 0
    assert (shore['painted_land_pixels'], shore['painted_without_land_evidence']) == (0, 0)
    # The producer's alpha never exceeds round(255 x ocean share), so QA's NOAA exemption holds.
    assert shore['shore_water']['alpha_over_ocean_share_pixels'] == 0
    # The fill now closes the NOAA water over mosaic land, which the bare +3 m mask calls land.
    assert shore['shore_water']['noaa_water_over_mosaic_land_pixels'] > 0
    assert mb01['painted_land_pixels'] > 0


def test_shore_clip_never_changes_survey_support_or_coverage(tmp_path, monkeypatch):
    # RETURN 1 (PR #4134): every supported native-zoom tile is clipped away entirely as NOAA land,
    # while the z<=13 overview survives. Support and coverage must match the no-water run; the
    # per-zoom tile counts must still match the tiles the archive holds.
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    shapely = pytest.importorskip('shapely')
    pytest.importorskip('scipy')
    from rasterio.warp import transform_bounds

    from skippercast import style
    from skippercast.seafloor.rough_first import read_tiles
    from tests.gis.test_relief_render_tiles import _grid
    from tests.gis.test_relief_stage_adapters import pmtiles_metadata

    monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, '1')
    bg = _grid(rio, tmp_path / 'mosaic.tif', np.full((30, 30), -10, dtype='float32'), (0, 300), 10)
    native = _grid(rio, tmp_path / 'native.tif', np.full((420, 420), -1, dtype='float32'), (-60, 360), 1)
    row = dict(id='synthetic', resolution_m=1, path=str(native), max_zoom=15)
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 5, 5, 295, 295, densify_pts=21)
    baked = style.load().view('baked')

    def fraction(water, z, x, y, builder, samples=tiles.SHORE_SAMPLES):
        return np.full((builder.TILE, builder.TILE), 0.0 if z >= 14 else 1.0, dtype='float32')

    monkeypatch.setattr(tiles, 'water_fraction', fraction)
    monkeypatch.setattr(tiles, 'near_water', lambda water, z, x, y, builder, band_px: np.ones(
        (builder.TILE, builder.TILE), dtype=bool))
    runs = {}
    for name, shore in (('plain', None), ('shore', shapely.box(0, 0, 1, 1))):
        out = tmp_path / name
        out.mkdir()
        tiles._render(bg, tmp_path / 'native.json', [row], bounds, out, 'synthetic', baked, water=shore)
        archive = read_tiles((out / 'relief.pmtiles').read_bytes())
        runs[name] = (archive, pmtiles_metadata(out / 'relief.pmtiles'), (out / 'coverage.json').read_bytes())

    plain, shore = runs['plain'], runs['shore']
    assert any(z >= 14 for z, _, _ in plain[0]) and not any(z >= 14 for z, _, _ in shore[0])
    assert shore[1]['maxzoom'] == 13
    assert shore[2] == plain[2], 'coverage must not drop the native sources'
    assert [s['id'] for s in json.loads(shore[2])['native']] == ['synthetic']
    plain_zoom, shore_zoom = plain[1]['native_support_by_zoom'], shore[1]['native_support_by_zoom']
    assert plain_zoom.keys() == shore_zoom.keys()
    for z, entry in shore_zoom.items():
        assert entry['sources'] == plain_zoom[z]['sources'], z
        held = sum(1 for key in shore[0] if key[0] == int(z))
        assert entry['tiles'] == held and plain_zoom[z]['tiles'] == held + entry['shore_clipped'], z
    assert shore_zoom['15']['sources'] and shore_zoom['15']['tiles'] == 0 and shore_zoom['15']['shore_clipped'] > 0
    assert all('shore_clipped' not in entry for entry in plain_zoom.values())


def test_underlay_fills_unpainted_pixels_and_ramps_the_seam():
    np = pytest.importorskip('numpy')
    pytest.importorskip('scipy')
    rgba = _rgba(np, 100)
    bg = np.zeros_like(rgba)
    bg[..., :3] = 200
    bg[:, :180, 3] = 255                                     # overview evidence ends at column 180
    allowed = np.ones((256, 256), dtype=bool)
    allowed[200:] = False                                    # outside the clip region

    out = tiles.underlay(rgba, bg, allowed, blend_px=4)

    np.testing.assert_array_equal(out[:200, 100:180], bg[:200, 100:180])   # gap shows the overview
    np.testing.assert_array_equal(out[:, 180:], rgba[:, 180:])             # no overview, stays empty
    np.testing.assert_array_equal(out[200:], rgba[200:])                   # never outside the region
    np.testing.assert_array_equal(out[:200, :96], rgba[:200, :96])         # native interior untouched
    edge = out[:200, 96:100, 1].astype(int)                  # 90 -> 200 ramp on the last 3 native px
    assert (np.diff(edge, axis=1) > 0).all() and (edge[:, 0] == 90).all() and (edge[:, -1] < 200).all()
    np.testing.assert_array_equal(out[:200, 96:100, 3], 255)
    np.testing.assert_array_equal(tiles.underlay(rgba, np.zeros_like(rgba), allowed), rgba)


def _alpha_rgb(np, blob):
    from rasterio.errors import NotGeoreferencedWarning
    from rasterio.io import MemoryFile
    import warnings

    with warnings.catch_warnings(), MemoryFile(blob, ext='.png') as memory:
        warnings.simplefilter('ignore', NotGeoreferencedWarning)
        with memory.open(driver='PNG') as image:
            data = image.read()
    if data.shape[0] == 3:
        data = np.concatenate([data, np.full((1,) + data.shape[1:], 255, 'uint8')])
    return np.moveaxis(data, 0, -1)


def test_render_with_water_underlays_native_gaps_without_changing_support(tmp_path, monkeypatch):
    # Intertidal flats (+1 m): the mosaic keeps them (<= 3 m), the native mask drops them (> 0 m), so
    # z14-15 left them blank. With --water they show the overview colour; native pixels away from the
    # seam, survey support and coverage are unchanged. A tile with no native paint at all is emitted
    # only as display (shore_underlay_only) and never raises the coverage zoom.
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    shapely = pytest.importorskip('shapely')
    pytest.importorskip('scipy')
    from rasterio.warp import transform_bounds
    from scipy.ndimage import distance_transform_edt

    from skippercast import style
    from skippercast.seafloor.rough_first import read_tiles
    from tests.gis.test_relief_render_tiles import _grid
    from tests.gis.test_relief_stage_adapters import pmtiles_metadata

    monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, '1')
    monkeypatch.setattr(tiles, 'water_fraction', lambda water, z, x, y, builder, samples=4: np.ones(
        (builder.TILE, builder.TILE), dtype='float32'))
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 5, 5, 295, 295, densify_pts=21)
    baked = style.load().view('baked')
    mosaic = np.full((30, 30), -10, dtype='float32')
    mosaic[:, :15] = 1
    bg = _grid(rio, tmp_path / 'mosaic.tif', mosaic, (0, 300), 10)

    def render(case, native_values):
        native = _grid(rio, tmp_path / f'{case}-native.tif', native_values, (-60, 360), 1)
        row = dict(id='synthetic', resolution_m=1, path=str(native), max_zoom=15)
        runs = {}
        for name, shore in (('plain', None), ('shore', shapely.box(0, 0, 1, 1))):
            out = tmp_path / f'{case}-{name}'
            out.mkdir()
            tiles._render(bg, tmp_path / 'native.json', [row], bounds, out, 'synthetic', baked, water=shore)
            runs[name] = (read_tiles((out / 'relief.pmtiles').read_bytes()), pmtiles_metadata(out / 'relief.pmtiles'),
                          (out / 'coverage.json').read_bytes())
        plain, shore = runs['plain'], runs['shore']
        assert shore[2] == plain[2], 'coverage must not change'
        assert shore[1]['shore_edge']['underlay'] == 'mosaic-overview'
        for z, entry in shore[1]['native_support_by_zoom'].items():
            before = plain[1]['native_support_by_zoom'][z]
            assert entry['sources'] == before['sources'], z
            held = sum(1 for key in shore[0] if key[0] == int(z))
            assert entry['tiles'] == held, z
            assert before['tiles'] == held - entry['shore_underlay_only'] + entry['shore_clipped'], z
        return plain, shore

    flats = np.full((420, 420), -1, dtype='float32')
    flats[:, :210] = 1                                       # x < 150 m: flats
    plain, shore = render('flats', flats)
    gained = 0
    for key in (k for k in plain[0] if k[0] == 15):
        before, after = _alpha_rgb(np, plain[0][key]), _alpha_rgb(np, shore[0][key])
        painted = before[..., 3] != 0
        assert painted.any() and (after[..., 3][painted] == 255).all()
        interior = distance_transform_edt(painted) > tiles.SHORE_BLEND_PX
        np.testing.assert_array_equal(after[interior], before[interior])
        gained += np.count_nonzero((after[..., 3] != 0) & ~painted)
    assert gained > 1000, gained

    plain, shore = render('dry', np.full((420, 420), 1, dtype='float32'))
    assert not any(z >= 14 for z, _, _ in plain[0])
    assert any(z == 15 for z, _, _ in shore[0])
    z15 = shore[1]['native_support_by_zoom']['15']
    assert z15['sources'] == [] and z15['tiles'] == z15['shore_underlay_only'] > 0
    assert json.loads(shore[2])['native'] == []

    # Farther than the shore band from NOAA ocean (a harbour the water stage dropped), --water changes
    # nothing: no underlay, no clip, the same tiles as the plain run.
    monkeypatch.setattr(tiles, 'water_fraction', lambda water, z, x, y, builder, samples=4: np.zeros(
        (builder.TILE, builder.TILE), dtype='float32'))
    monkeypatch.setattr(tiles, 'near_water', lambda water, z, x, y, builder, band_px: np.zeros(
        (builder.TILE, builder.TILE), dtype=bool))
    plain, shore = render('far', flats)
    assert plain[0] == shore[0]


def _ocean_from_x(tmp_path, x0):
    """A reviewed-style WGS84 ocean GeoJSON covering EPSG:3310 x >= x0 m, read as the stage reads it."""
    from pyproj import Transformer

    to_wgs = Transformer.from_crs('EPSG:3310', 'EPSG:4326', always_xy=True)
    ring = [list(to_wgs.transform(px, py)) for px, py in ((x0, -500), (2000, -500), (2000, 1000), (x0, 1000), (x0, -500))]
    path = tmp_path / 'water.geojson'
    path.write_text(json.dumps({'type': 'FeatureCollection', 'features': [
        {'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Polygon', 'coordinates': [ring]}}]}))
    return tiles.read_water(path)


def test_water_flats_recolours_only_painted_flats_noaa_calls_ocean(tmp_path):
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    pytest.importorskip('shapely')

    rgba = np.zeros((4, 10, 10), dtype='uint8')
    rgba[:3] = 200
    rgba[3] = 255
    rgba[3, 0] = 0                                            # an unpainted row stays unpainted
    src = tmp_path / 'overview.tif'
    with rio.open(src, 'w', driver='GTiff', width=10, height=10, count=4, dtype='uint8', crs='EPSG:3310',
                  transform=rio.transform.from_origin(0, 100, 10, 10)) as ds:
        ds.write(rgba)
    flats = np.zeros((10, 10), dtype=bool)
    flats[:, :8] = True                                       # mosaic >= 0 m at x < 80 m
    water = _ocean_from_x(tmp_path, 45)                       # NOAA ocean from x = 45 m (cell 4 touched)

    changed = tiles.water_flats(src, tmp_path / 'out.tif', flats, water, (1, 2, 3), rows=3)

    with rio.open(tmp_path / 'out.tif') as ds:
        out = ds.read()
    hit = np.zeros((10, 10), dtype=bool)
    hit[1:, 4:8] = True                                       # painted, flats, touched by the ocean
    assert changed == hit.sum()
    np.testing.assert_array_equal(np.moveaxis(out[:3], 0, -1)[hit], np.tile([1, 2, 3], (hit.sum(), 1)))
    np.testing.assert_array_equal(out[:, ~hit], rgba[:, ~hit])
    with pytest.raises(ValueError, match='overview grid'):
        tiles.water_flats(src, tmp_path / 'bad.tif', flats[:5], water, (1, 2, 3))


def test_render_with_water_paints_flats_inside_noaa_ocean_as_shallow_water(tmp_path, monkeypatch):
    # PRP run 149: CoNED hydro-flattens the harbour to +0.5 m, the engine paints it as land, and the
    # z14-15 underlay showed that land paint across a basin NOAA calls water. With --water, flats the
    # ocean polygon touches get the engine's flat 0 ft water colour at every zoom; support and coverage
    # stay as they were and no land paint is left inside NOAA ocean.
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    pytest.importorskip('scipy')
    from rasterio.warp import transform_bounds

    from skippercast import style
    from skippercast.relief.nearshore import Nearshore, to_bytes
    from skippercast.seafloor.rough_first import read_tiles
    from tests.gis.test_relief_render_tiles import _grid
    from tests.gis.test_relief_stage_adapters import pmtiles_metadata

    monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, '1')
    baked = style.load().view('baked')
    mosaic = np.full((30, 30), -10, dtype='float32')
    mosaic[:, :15] = 0.5                                      # x < 150 m: hydro-flattened +0.5 m
    bg = _grid(rio, tmp_path / 'mosaic.tif', mosaic, (0, 300), 10)
    native_values = np.full((420, 420), -1, dtype='float32')
    native_values[:, :210] = 0.5                              # the native mask drops it too
    native = _grid(rio, tmp_path / 'native.tif', native_values, (-60, 360), 1)
    row = dict(id='synthetic', resolution_m=1, path=str(native), max_zoom=15)
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 5, 5, 295, 295, densify_pts=21)
    water = _ocean_from_x(tmp_path, 100)                      # NOAA: the basin x = 100..150 m is ocean
    builder = tiles._builder()
    flat = Nearshore(np.full((16, 16), 0.5), 10.0, (0, 0, 160, 160), baked)
    land_rgb = tuple(to_bytes(flat.base('overview'))[8, 8])
    water_rgb = tuple(tiles.flat_water_rgb(baked, 10.0))
    assert land_rgb != water_rgb

    def copy_only(src, dst, flats, water, colour):
        shutil.copyfile(src, dst)
        return 0

    runs = {}
    for name, shore in (('plain', None), ('before', water), ('shore', water)):
        out = tmp_path / name
        out.mkdir()
        with monkeypatch.context() as patch:
            if name == 'before':                              # --water as it was: the underlay shows land paint
                patch.setattr(tiles, 'water_flats', copy_only)
            tiles._render(bg, tmp_path / 'native.json', [row], bounds, out, 'synthetic', baked, water=shore)
        runs[name] = (read_tiles((out / 'relief.pmtiles').read_bytes()), pmtiles_metadata(out / 'relief.pmtiles'),
                      (out / 'coverage.json').read_bytes())
    plain, before, shore = runs['plain'], runs['before'], runs['shore']
    assert shore[2] == plain[2], 'coverage must not change'
    assert shore[1]['shore_edge']['flats'] == tiles.SHORE_FLATS and shore[1]['shore_edge']['flats_cells'] > 0
    for z, entry in shore[1]['native_support_by_zoom'].items():
        assert entry['sources'] == plain[1]['native_support_by_zoom'][z]['sources'], z

    def colours(archive):
        land = wet = 0
        for (z, x, y), blob in archive.items():
            rgba = _alpha_rgb(np, blob)
            # Pixels wholly inside NOAA ocean (shore pixels may sample a land cell beside the polygon).
            ocean = (tiles.water_fraction(water, z, x, y, builder) == 1) & (rgba[..., 3] != 0)
            land += np.count_nonzero(ocean & (rgba[..., :3] == land_rgb).all(axis=-1))
            wet += np.count_nonzero(ocean & (rgba[..., :3] == water_rgb).all(axis=-1))
        return land, wet

    before_land, _ = colours(before[0])
    land, wet = colours(shore[0])
    assert before_land > 500, 'control: the underlay shows land paint across the flats inside NOAA ocean'
    assert land == 0 and wet > 500, (land, wet)
    assert before[0].keys() == shore[0].keys()
