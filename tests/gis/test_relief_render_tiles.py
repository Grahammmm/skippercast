"""Synthetic controls for the R5a nearshore raster boundary (no region data)."""
import json
import runpy
import warnings

import pytest

from skippercast import style
from skippercast.relief import receipts, tiles
from tests._support import ROOT
from tests.gis.test_relief_stage_adapters import pmtiles_metadata

pytestmark = pytest.mark.gis


def _grid(rio, path, values, origin, cell):
    with rio.open(path, 'w', driver='GTiff', width=values.shape[1], height=values.shape[0],
                  count=1, dtype=values.dtype, crs='EPSG:3310',
                  transform=rio.transform.from_origin(*origin, cell, cell)) as ds:
        ds.write(values, 1)
    return path


def test_render_chunk_size_and_1m_2m_seam_preserve_support(tmp_path):
    # A repartition must not change shading of a real pile or erase holes. Where
    # the 1m footprint ends, the 40m feather should meet the 2m tier without a step.
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    pytest.importorskip('scipy')
    from skippercast.relief.nearshore import Nearshore

    baked = style.load().view('baked')
    builder = tiles._builder()
    gold = runpy.run_path(str(ROOT / 'scripts/style/make_synthetic_goldens.py'))
    fine, *_ = gold['surface_1m'](11)
    fine = np.asarray(fine, dtype='float32')
    h, w = fine.shape
    engine = Nearshore(fine, 1, (0, 0, w, h), baked)
    assert engine.piles()[1], 'the chunk control must exercise the pile compositor'
    fine[:, :12] = np.nan
    finepath = _grid(rio, tmp_path / 'fine.tif', fine, (0, h), 1)
    coarse = np.full((h // 2 + 100, w // 2 + 100), -30, dtype='float32')
    coarsepath = _grid(rio, tmp_path / 'coarse.tif', coarse, (-100, h + 100), 2)
    with rio.open(finepath) as src, rio.open(coarsepath) as base:
        profile = dict(src.profile, dtype='uint8', count=4)
        paths = [tmp_path / f'bake{chunk}.tif' for chunk in (83, 512)]
        for path, chunk in zip(paths, (83, 512)):
            with rio.open(path, 'w', **profile) as dst:
                tiles._bake(src, [(base, True)], baked, {'closeup': dst}, builder, native=True, chunk=chunk)
        with rio.open(paths[0]) as a, rio.open(paths[1]) as b:
            first, second = a.read(), b.read()
        np.testing.assert_array_equal(first[3] != 0, np.isfinite(fine) & (fine <= 0) & (fine >= -builder.SHALLOW_M))
        assert np.max(np.abs(first.astype(int) - second.astype(int))) <= 1

    # Check the seam on the same 2m depth ramp, not on a hand-picked equal RGB row.
    coarse_rgb = Nearshore(coarse, 2, (-100, h + 100 - 2 * coarse.shape[0],
                                     -100 + 2 * coarse.shape[1], h + 100), baked).base('closeup')[50, 50]

    def lightness(rgb):
        linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
        return 116 * np.cbrt(linear @ np.array([0.2126, 0.7152, 0.0722])) - 16

    seam = first[:, h // 4:3 * h // 4, 12]
    seam = seam[:3, seam[3] == 255].T / 255
    assert len(seam) > 0
    step = np.max(np.abs(lightness(seam) - lightness(coarse_rgb)))
    assert step <= 3, f'1 m/2 m seam step ΔL* {step:.3f} exceeds 3'


def test_render_certified_zoom_requires_every_core_cell_and_never_opens_substrate(tmp_path, monkeypatch):
    # Same certified survey with one interpolated island must lose at least one
    # detail tile; a cap alone cannot certify it. A forbidden class raster cannot
    # silently become an input (native support_class is evidence, not substrate).
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    pytest.importorskip('scipy')
    from rasterio.warp import transform_bounds

    bg = _grid(rio, tmp_path / 'mosaic.tif', np.full((30, 30), -10, dtype='float32'), (0, 300), 10)
    native = _grid(rio, tmp_path / 'native.tif', np.full((420, 420), -10, dtype='float32'), (-60, 360), 1)
    cert = tmp_path / 'support.tif'
    substrate = tmp_path / 'substrate.tif'
    substrate.touch()
    manifest = tmp_path / 'native.json'
    row = dict(id='synthetic', resolution_m=1, path=str(native), support_path=str(cert),
               max_zoom=17, substrate_path=str(substrate))
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 5, 5, 295, 295, densify_pts=21)
    original = rio.open

    def guarded(path, *args, **kwargs):
        assert 'substrate' not in str(path)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(rio, 'open', guarded)
    # Spawned bake workers would not inherit the guard: bake in this process.
    monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, '1')
    metadata = []
    for degraded in (False, True):
        support = np.full((420, 420), 3, dtype='uint8')
        if degraded:
            support[135:285, 135:285] = 2
        _grid(rio, cert, support, (-60, 360), 1)
        out = tmp_path / str(degraded)
        out.mkdir()
        tiles._render(bg, manifest, [row], bounds, out, 'synthetic', style.load().view('baked'))
        sidecar = json.loads((out / 'coverage.json').read_bytes())
        assert sidecar['native'][0]['id'] == 'synthetic'
        meta = pmtiles_metadata(out / 'relief.pmtiles')
        assert meta['bounds'] == list(bounds)
        metadata.append(meta['native_support_by_zoom'])
    for zoom in ('16', '17'):
        assert metadata[0][zoom]['tiles'] > 0 and metadata[0][zoom]['omitted_uncertified'] == 0
        assert metadata[1][zoom]['tiles'] < metadata[0][zoom]['tiles']
        assert metadata[1][zoom]['omitted_uncertified'] > 0


def test_native_paint_stays_inside_mosaic_land_mask(tmp_path, monkeypatch):
    # Native water can straddle a coarser mosaic shoreline. Native alpha alone
    # must not let that water paint over mosaic land or missing evidence.
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    pytest.importorskip('scipy')
    from rasterio.errors import NotGeoreferencedWarning
    from rasterio.io import MemoryFile
    from rasterio.warp import Resampling, reproject, transform_bounds
    from skippercast.relief import qa
    from skippercast.seafloor.rough_first import read_tiles

    mosaic = np.full((30, 30), -10, dtype='float32')
    mosaic[:, :12] = 5
    bg = _grid(rio, tmp_path / 'mosaic.tif', mosaic, (0, 300), 10)
    native = _grid(rio, tmp_path / 'native.tif', np.full((420, 420), -1, dtype='float32'), (-60, 360), 1)
    row = dict(id='synthetic', resolution_m=1, path=str(native), max_zoom=15)
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 5, 5, 295, 295, densify_pts=21)
    # A full float mosaic per destination tile makes regional assembly scale with
    # the product of the source area and the tile count. Keep one evidence band.
    bands = []

    def observe(src, *args, **kwargs):
        if isinstance(src, np.ndarray):
            assert (src.shape, src.dtype) != (mosaic.shape, mosaic.dtype), 'full float mosaic submitted again'
        elif src.ds.shape == mosaic.shape and src.ds.count == 1 and src.ds.dtypes[0] == 'uint8':
            bands.append(src.ds)
        return reproject(src, *args, **kwargs)

    monkeypatch.setattr(rio.warp, 'reproject', observe)
    tiles._render(bg, tmp_path / 'native.json', [row], bounds, tmp_path, 'synthetic', style.load().view('baked'))
    assert len(bands) >= 2 and all(ds is bands[0] and ds.closed for ds in bands)

    water_paint = {14: 0, 15: 0}
    land_paint = missing_paint = 0
    archive = read_tiles((tmp_path / 'relief.pmtiles').read_bytes())
    with rio.open(bg) as source:
        for (z, x, y), blob in archive.items():
            if z not in water_paint:
                continue
            with warnings.catch_warnings(), MemoryFile(blob, ext='.png') as memory:
                warnings.simplefilter('ignore', NotGeoreferencedWarning)
                with memory.open(driver='PNG') as image:
                    opaque = image.dataset_mask() != 0
            evidence = np.full(opaque.shape, np.nan, dtype='float32')
            reproject(rio.band(source, 1), evidence, dst_transform=qa._tile_grid(z, x, y),
                      dst_crs='EPSG:3857', dst_nodata=np.nan, resampling=Resampling.nearest, tolerance=0)
            finite = np.isfinite(evidence)
            land_paint += np.count_nonzero(opaque & finite & (evidence > 3))
            missing_paint += np.count_nonzero(opaque & ~finite)
            water_paint[z] += np.count_nonzero(opaque & finite & (evidence <= 3))
    assert land_paint == missing_paint == 0, (land_paint, missing_paint, water_paint)
    assert water_paint[14] > 0 and water_paint[15] > 0, water_paint


def test_mask_band_matches_float_evidence_at_every_tile_pixel(tmp_path):
    np = pytest.importorskip('numpy')
    rio = pytest.importorskip('rasterio')
    from rasterio.warp import Resampling, reproject, transform

    builder = tiles._builder()
    # Span two write blocks, a jagged shore, the inclusive +3 m cutoff and holes.
    pattern = np.array([-40, 0, 3, 3.01, 10, np.nan, builder.NODATA], dtype='float32')
    raw = np.resize(pattern, (1029, 259))
    path = _grid(rio, tmp_path / 'depth.tif', raw, (-1300, 5150), 10)
    with rio.open(path) as ds:
        bg = tiles._depth(ds, None, builder)
        bg[~np.isfinite(bg)] = builder.NODATA
        with tiles._evidence_band(bg, ds, builder) as band:
            assert np.array_equal(band.ds.read(1), bg != builder.NODATA)
            for z, northing in ((10, 0), (13, 0), (15, -5120), (17, 5140)):
                (lon,), (lat,) = transform(ds.crs, 'EPSG:4326', [0], [northing])
                xs, ys = builder.tile_range((lon, lat, lon, lat), z)
                key = z, xs.start, ys.start
                expected = np.full((256, 256), builder.NODATA, dtype=bg.dtype)
                reproject(bg, expected, src_transform=ds.transform, src_crs=ds.crs,
                          dst_transform=builder.tile_grid(*key, pad=0)[0], dst_crs='EPSG:3857',
                          src_nodata=builder.NODATA, dst_nodata=builder.NODATA,
                          resampling=Resampling.nearest, tolerance=0)
                actual = tiles._mosaic_evidence(band, *key, builder)
                assert np.array_equal(actual, expected != builder.NODATA)
                assert actual.any() and not actual.all()


def test_morro_bay_mosaic_water_uses_unshaded_depth_ramp(tmp_path):
    # At the render boundary, missing the region switch leaves shaded water;
    # applying it too broadly changes the control or the native PNG payloads.
    import numpy as np
    import rasterio as rio
    from rasterio.errors import NotGeoreferencedWarning
    from rasterio.io import MemoryFile
    from rasterio.warp import Resampling, reproject, transform_bounds
    from skippercast.relief.nearshore import Nearshore, to_bytes
    from skippercast.seafloor.rough_first import read_tiles

    baked = style.load('nearshore-v1.0.0').view('baked')
    elevation = np.full((40, 50), -17., dtype='float32')
    elevation[:, :25] += np.cos(np.arange(25)) * 4
    elevation[:, 40:] = 1.
    elevation[:, 45:] = 5.
    elevation[:2, :] = np.nan
    mosaic = _grid(rio, tmp_path / 'mosaic.tif', elevation, (0, 400), 10)
    fine = np.broadcast_to(-12 + 2 * np.cos(np.arange(620) / 8), (520, 620)).astype('float32')
    native = _grid(rio, tmp_path / 'native.tif', fine, (-60, 460), 1)
    support = _grid(rio, tmp_path / 'support.tif', np.full(fine.shape, 3, dtype='uint8'), (-60, 460), 1)
    rows = [dict(id='synthetic', resolution_m=1, path=str(native), support_path=str(support), max_zoom=17)]
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 25, 25, 495, 405)
    clip = transform_bounds('EPSG:4326', 'EPSG:3857', *bounds)
    before = [path.read_bytes() for path in (mosaic, native)]
    archives = []
    for label in ('morro-bay', 'synthetic'):
        out = tmp_path / label
        out.mkdir()
        tiles._render(mosaic, tmp_path / 'native.json', rows, bounds, out, label, baked)
        archives.append(read_tiles((out / 'relief.pmtiles').read_bytes()))
    assert [path.read_bytes() for path in (mosaic, native)] == before
    morro, control = archives
    assert morro.keys() == control.keys()
    for zoom in (14, 15, 16, 17):
        keys = [key for key in morro if key[0] == zoom]
        assert keys, f'fixture must emit native z{zoom}'
        assert all(morro[key] == control[key] for key in keys)

    builder = tiles._builder()
    reference = Nearshore(np.where(elevation <= 3, elevation, np.nan), 10, (0, 0, 500, 400), baked)
    assert not reference.piles_enabled()
    valid = ~reference.nodata
    with rio.open(mosaic) as src:
        profile = dict(driver='GTiff', width=src.width, height=src.height, crs=src.crs,
                       transform=src.transform, count=4, dtype='uint8')
    with MemoryFile() as shaded_mem, MemoryFile() as ramp_mem:
        with shaded_mem.open(**profile) as shaded_ds, ramp_mem.open(**profile) as ramp_ds:
            rgba = np.zeros((4, *elevation.shape), dtype='uint8')
            rgba[3, valid] = 255
            rgba[:3, valid] = to_bytes(reference.base('overview'))[valid].T
            shaded_ds.write(rgba)
            rgba[:3, reference.water] = to_bytes(reference.depth_rgb())[reference.water].T
            ramp_ds.write(rgba)

            def decode(blob):
                with warnings.catch_warnings(), MemoryFile(blob, ext='.png') as memory:
                    warnings.simplefilter('ignore', NotGeoreferencedWarning)
                    with memory.open(driver='PNG') as image:
                        return image.read().transpose(1, 2, 0)

            samples = dict(water=0, land=0, nodata=0, shaded_difference=0, ramp_mismatch=0)
            for key in (key for key in morro if key[0] == 13):
                z, x, y = key
                region = builder.tile_core_region(z, x, y, clip)
                ramp = tiles._tile(ramp_ds, z, x, y, builder)
                shaded = tiles._tile(shaded_ds, z, x, y, builder)
                assert ramp is not None and shaded is not None
                ramp[~region] = shaded[~region] = 0
                actual, other = decode(morro[key]), decode(control[key])
                np.testing.assert_array_equal(other, shaded)
                np.testing.assert_array_equal(actual[..., 3], other[..., 3])
                transform, _ = builder.tile_grid(z, x, y, pad=0)
                for name in ('water', 'land', 'nodata'):
                    # Require zero weight on cells of any other class. The
                    # padding rules out truncated kernels at the raster edge.
                    mask = np.pad(~getattr(reference, name), 2, constant_values=True).astype('float32')
                    fraction = np.ones(region.shape, dtype='float32')
                    reproject(mask, fraction, src_crs=ramp_ds.crs,
                              src_transform=rio.transform.from_origin(-20, 420, 10, 10),
                              dst_crs='EPSG:3857', dst_transform=transform,
                              dst_nodata=1, resampling=Resampling.bilinear, tolerance=0)
                    inside = region & (fraction == 0)
                    samples[name] += np.count_nonzero(inside)
                    if name == 'water':
                        samples['shaded_difference'] += np.count_nonzero(np.any(other[inside, :3] != ramp[inside, :3], axis=1))
                        samples['ramp_mismatch'] += np.count_nonzero(np.any(actual[inside, :3] != ramp[inside, :3], axis=1))
                    else:
                        np.testing.assert_array_equal(actual[inside, :3], other[inside, :3])
    assert all(samples[name] for name in ('water', 'land', 'nodata', 'shaded_difference')), samples
    assert samples['ramp_mismatch'] == 0, f"water RGB differs from the unchanged ramp: {samples}"


def test_parallel_grid_bakes_write_the_same_archive_bytes(tmp_path, monkeypatch):
    # Three grids (mosaic, a certified 1 m tier, a 2 m tier beneath it) bake in separate
    # processes; the archive and sidecar must be byte-identical to the in-process bake.
    import numpy as np
    import rasterio as rio
    from rasterio.warp import transform_bounds

    baked = style.load('nearshore-v1.0.0').view('baked')
    mosaic = _grid(rio, tmp_path / 'mosaic.tif', np.full((40, 50), -17., dtype='float32'), (0, 400), 10)
    wave = np.cos(np.arange(620) / 8)
    fine = _grid(rio, tmp_path / 'fine.tif', np.broadcast_to(-12 + 2 * wave, (520, 620)).astype('float32'),
                 (-60, 460), 1)
    support = _grid(rio, tmp_path / 'support.tif', np.full((520, 620), 3, dtype='uint8'), (-60, 460), 1)
    medium = _grid(rio, tmp_path / 'medium.tif', np.broadcast_to(-14 + wave[::2], (200, 310)).astype('float32'),
                   (-100, 300), 2)
    rows = [dict(id='fine', resolution_m=1, path=str(fine), support_path=str(support), max_zoom=17),
            dict(id='medium', resolution_m=2, path=str(medium), max_zoom=15)]
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 25, 25, 495, 405)
    assert tiles._shipped_style(baked) is not None, 'the fixture must reach the process pool'
    outputs = []
    for workers in ('1', '3'):
        monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, workers)
        out = tmp_path / f'workers{workers}'
        out.mkdir()
        tiles._render(mosaic, tmp_path / 'native.json', rows, bounds, out, 'synthetic', baked)
        outputs.append([(out / name).read_bytes() for name in ('relief.pmtiles', 'coverage.json')])
    assert outputs[0] == outputs[1]


def test_interrupted_bakes_resume_only_complete_grids(tmp_path, monkeypatch, capsys):
    # Use the real stage recovery path. A crash can leave an apparently valid
    # TIFF without its certified sibling, or after all bakes but before packing.
    import numpy as np
    import rasterio as rio
    from rasterio.warp import transform_bounds
    from shapely.geometry import box

    baked = style.load('nearshore-v1.0.0').view('baked')
    mosaic = _grid(rio, tmp_path / 'mosaic.tif', np.full((12, 12), -17., dtype='float32'), (0, 120), 10)
    fine = _grid(rio, tmp_path / 'fine.tif', np.full((120, 120), -12., dtype='float32'), (0, 120), 1)
    cert = _grid(rio, tmp_path / 'support.tif', np.full((120, 120), 3, dtype='uint8'), (0, 120), 1)
    rows = [dict(id='fine', resolution_m=1, path=str(fine), support_path=str(cert), max_zoom=17)]
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 10, 10, 110, 110)
    region = receipts.Region(tmp_path, 'morro-bay')
    target = region.dir / tiles.TARGET
    monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, '1')

    def render(out, generation=None):
        tiles._render(mosaic, tmp_path / 'native.json', rows, bounds, out, region.id, baked,
                      water=box(*bounds), generation=generation)

    reference = tmp_path / 'reference'
    reference.mkdir()
    render(reference)
    expected = {p.name: p.read_bytes() for p in reference.iterdir()}
    assert set(expected) == {'coverage.json', 'relief.pmtiles'}

    def build(out):
        render(out, region.read(region.receipt_path('tiles', 'public'))['generation'])

    run = receipts.StageRun(region, 'tiles', build, 'a' * 64, scope='public', target=tiles.TARGET)
    bake = tiles._bake_all

    def interrupt(jobs, view):
        bake(jobs, view)
        raise RuntimeError('interrupted before packing')

    monkeypatch.setattr(tiles, '_bake_all', interrupt)
    assert receipts.run_stage(run).state == 'failed'
    failed = next(target.parent.glob('tiles.failed-*'))
    scratch = next(failed.glob('.bakes-*'))
    (scratch / '1-certified.tif').write_bytes(b'torn')
    # A crash before the receipt writer could rename the attempt.
    failed.rename(target.with_name('tiles.tmp-123'))
    capsys.readouterr()
    pending = []

    def resume(jobs, view):
        pending.extend(j['path'] for j in jobs)
        bake(jobs, view)

    monkeypatch.setattr(tiles, '_bake_all', resume)
    result = receipts.run_stage(run)
    assert result.state == 'ok', result
    assert 'reused 1/2' in capsys.readouterr().out
    assert pending == [str(fine)]
    assert {p.name: p.read_bytes() for p in target.iterdir()} == expected
    assert receipts.check(region, 'tiles', 'public').done
    pending.clear()
    run.code_digest = 'b' * 64
    assert receipts.run_stage(run).state == 'ok'
    assert pending == [str(mosaic), str(fine)]  # other generation cannot supply even the valid overview


def test_disjoint_lower_grid_skips_only_an_empty_feather(tmp_path, monkeypatch):
    import numpy as np
    import rasterio as rio

    builder = tiles._builder()
    view = style.load().view('baked')
    data = np.full((20, 20), -12., dtype='float32')
    near = _grid(rio, tmp_path / 'near.tif', data, (0, 20), 1)
    far = _grid(rio, tmp_path / 'far.tif', data, (10000, 20), 1)
    with rio.open(near) as src, rio.open(far) as other:
        def read(lower):
            _, _, _, _, core, support, image = next(tiles.assemble_windows(src, lower, view, builder, native=True))
            return support, image.base('overview')[core]

        expected = read([(src, False)])
        monkeypatch.setattr(builder, 'feather_tier', lambda *a: pytest.fail('disjoint feather'))
        actual = read([(src, False), (other, True)])
        for before, after in zip(expected, actual):
            np.testing.assert_array_equal(before, after)


def test_project_once_per_window_and_crs_but_intersect_every_grid(tmp_path, monkeypatch):
    from types import SimpleNamespace

    import numpy as np
    import rasterio as rio
    from rasterio import warp

    builder = tiles._builder()
    view = style.load().view('baked')
    data = np.full((20, 320), -12., dtype='float32')
    data[:, 6:10] = np.nan
    fine = _grid(rio, tmp_path / 'fine.tif', data, (0, 20), 1)
    base = _grid(rio, tmp_path / 'base.tif', np.full_like(data, -25.), (0, 20), 1)
    away = _grid(rio, tmp_path / 'away.tif', data, (10000, 20), 1)
    foreign = SimpleNamespace(crs=rio.crs.CRS.from_epsg(6339), width=5, height=5,
                              transform=rio.transform.from_origin(0, 20, 1, 1))
    calls = []
    project = warp.transform_bounds

    def counted(src, dst, *bounds, **opts):
        calls.append((dst.to_epsg(), bounds))
        return project(src, dst, *bounds, **opts)

    with rio.open(fine) as src, rio.open(base) as near, rio.open(away) as far:
        def images(lower):
            return [(support, image.filled[core]) for *_, core, support, image in
                    tiles.assemble_windows(src, lower, view, builder, native=True, chunk=160)]

        expected = images([(near, False)])
        monkeypatch.setattr(warp, 'transform_bounds', counted)
        actual = images([(far, False), (foreign, True), (near, False), (foreign, True)])
    assert len(expected) == len(actual) == 2
    for before, after in zip(expected, actual):
        for left, right in zip(before, after):
            np.testing.assert_array_equal(left, right)
    assert [dst for dst, _ in calls] == [3310, 6339, 3310, 6339]
    assert calls[0][1] != calls[2][1]  # the second halo has its own bounds


@pytest.mark.parametrize('value', ['0', '-2', 'four', '1.5'])
def test_bake_workers_setting_must_be_a_positive_whole_number(monkeypatch, value):
    monkeypatch.setenv(tiles.BAKE_WORKERS_ENV, value)
    with pytest.raises(ValueError, match=tiles.BAKE_WORKERS_ENV):
        tiles._bake_workers()
