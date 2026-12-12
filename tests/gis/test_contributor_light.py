"""Real GeoTIFF inputs, offline. Contributor identity is only a control for illumination."""
import json
from types import SimpleNamespace

import numpy as np
import pytest
import rasterio as rio

from skippercast import style
from skippercast.relief import contributor_light as light, receipts, tiles
from skippercast.relief import nearshore
from skippercast.seafloor.rough_first import read_tiles
from tests.gis.test_relief_render_tiles import _grid

pytestmark = pytest.mark.gis


def step(height=32):
    x = np.arange(12)
    labels = np.tile(np.where(x < 6, 7, 3), (height, 1)).astype('uint32')
    z = np.where(labels == 7, -25, -23).astype('float32')
    return z, labels


def test_only_repeated_consistent_steps_not_planar_slopes_or_noisy_joins():
    z, ids = step()
    assert list(light.offsets(z, ids)) == list(light.offsets(z.T, ids.T)) == [(3, 7)]
    assert list(light.offsets(z[:-1], ids[:-1])) == []
    ramp = np.tile(np.arange(12) / 8, (32, 1))
    assert list(light.offsets(ramp, ids)) == []
    # A real continuous incline dominates a small, same-sign residual.
    assert list(light.offsets(ramp + z / 32, ids)) == []
    z[-1] = z[-1, ::-1]
    assert list(light.offsets(z, ids)) == []
    z, ids = step()
    ids[:, 4] = 0  # too little evidence on the first side
    assert list(light.offsets(z, ids)) == []


def test_preserve_depth_support_and_slopes_on_each_side():
    z, ids = step()
    links = np.asarray([(3 << 32) | 7, (7 << 32) | 3], dtype='uint64')
    ramp = np.tile(np.arange(12) / 8, (32, 1))
    for values, keys in [(z + ramp, ids), ((z + ramp).T, ids.T)]:
        smooth = values - np.where(keys == 7, -25, -23)
        for expected, actual in zip(nearshore._gradient(smooth, -10, 10),
                                    nearshore._gradient(values, -10, 10, (keys, links)), strict=True):
            np.testing.assert_array_equal(actual, expected)
    args = (10, (0, 0, 120, 320), style.load().view('baked'))
    original = nearshore.Nearshore(z, *args)
    corrected = nearshore.Nearshore(z, *args, lighting=(ids, links))
    assert not np.array_equal(corrected.shade(), original.shade())
    np.testing.assert_array_equal(corrected.shade(), nearshore.Nearshore(np.full_like(z, -25), *args).shade())
    for field in ('filled', 'depth_ft', 'water', 'land', 'nodata'):
        np.testing.assert_array_equal(getattr(corrected, field), getattr(original, field))
    np.testing.assert_array_equal(corrected.depth_rgb(), original.depth_rgb())
    # A contact that did not pass the tests keeps *all* previous light and shadow.
    different = nearshore.Nearshore(z, *args, lighting=(ids + 10, links))
    np.testing.assert_array_equal(different.shade(), original.shade())
    for value in (np.nan, 0, 2):
        z[0, 0] = value
        with pytest.raises(ValueError, match='observed water'):
            nearshore.Nearshore(z, *args, lighting=(ids, links))


@pytest.fixture
def overview(tmp_path):
    region = receipts.Region(tmp_path, 'trinidad-klamath')
    selected, root = region.dir / 'select', region.dir / 'mosaic/public'
    for folder in (selected, root):
        folder.mkdir(parents=True)
    z, labels = step(48)
    z = np.hstack([z, z])
    z[0, :2] = [np.nan, 1]
    codes = np.full_like(z, 1, dtype='uint16')
    codes[:, 12:] = 2
    codes[1, 1] = 0
    profile = dict(driver='GTiff', width=24, height=48, crs='EPSG:3310',
                   transform=rio.transform.from_origin(0, 480, 10, 10))
    for name, data in [('elevation', z), ('contributor', codes)]:
        with rio.open(root / (name + '.tif'), 'w', count=1, dtype=data.dtype, **profile) as dst:
            dst.write(data, 1)
    inputs, files, rows = [], [], []
    for code in (1, 2):
        original = tmp_path / f'original-{code}.tif'
        ids = np.hstack([labels, labels]).astype('float32')
        ids[2, :5] = [np.nan, 0, -1, 1.5, 2**24]
        with rio.open(original, 'w', count=3, dtype='float32', **profile) as dst:
            dst.set_band_description(3, 'Contributor')
            dst.write(ids, 3)
        inputs.append(dict(role='original', path=str(original), sha256=receipts.sha256_file(original)))
        ident = 'noaa-bluetopo-' + receipts.sha256_bytes(str(original).encode())[:16]
        common = dict(id=ident, source_id='noaa-bluetopo', rights_class='public')
        files.append(dict(**common, path=str(original), decision='included'))
        rows.append(dict(**common, code=code, resolution_m=10))
    (selected / 'selection.json').write_text(json.dumps(dict(files=files)))
    (selected / 'native.json').write_text('[]')
    (root / 'manifest.json').write_text(json.dumps(dict(sources=rows)))

    def outputs(folder):
        return [dict(path=region.record(p), sha256=receipts.sha256_file(p)) for p in folder.iterdir()]

    upstream = {'select': dict(outputs=outputs(selected), inputs=inputs),
                'mosaic.public': dict(outputs=outputs(root))}
    return SimpleNamespace(region=region, upstream=upstream, scope='public',
                           args=SimpleNamespace(water=tmp_path / 'water.geojson', region_config=None,
                                                bluetopo_lighting=True))


def test_stage_binds_each_original_and_compares_only_known_water_in_one_file(overview):
    plan = tiles.plan(overview)
    assert plan.params['lighting'] == 'bluetopo-contributor-offsets-v1'
    assert [r.path for r in plan.inputs if r.role.startswith('lighting:')] == [
        r['path'] for r in overview.upstream['select']['inputs']]
    assert {'selection', 'contributor', 'mosaic-manifest'} <= {r.role for r in plan.inputs}
    with rio.open(tiles.elevation(overview)) as ds:
        labels, links = light.build(ds, overview.lighting_sources)
        assert not labels[0, :2].any() and not labels[1, 1] and not labels[2, :5].any()
        assert len(set(labels[8])) == 4  # same raw IDs in another file are separate
        switched = nearshore._crosses(labels[8, :-1], labels[8, 1:], links)
        assert list(np.flatnonzero(switched)) == [5, 17]
        baked = style.load().view('baked')

        def render(chunk, lighting):
            image = np.zeros((4, *ds.shape), dtype='uint8')
            for x, y, w, h, core, valid, view in tiles.assemble_windows(
                    ds, [], baked, tiles._builder(), chunk=chunk, lighting=lighting):
                block = image[:, y:y + h, x:x + w]
                block[:3, valid] = nearshore.to_bytes(view.base('overview')[core])[valid].T
                block[3, valid] = 255
            return image

        control = render(512, None)
        corrected = render(512, (labels, links))
        np.testing.assert_array_equal(corrected, render(21, (labels, links)))
        np.testing.assert_array_equal(control[3], corrected[3])
        assert not np.array_equal(control[:3], corrected[:3])
    overview.args.bluetopo_lighting = False
    assert 'lighting' not in tiles.plan(overview).params
    assert overview.lighting_sources is None


def test_bad_or_unattested_source_is_never_used(overview):
    source = overview.upstream['select']['inputs'][0]
    source['sha256'] = '0' * 64
    _, refs = light.inputs(overview)
    with rio.open(tiles.elevation(overview)) as ds, pytest.raises(receipts.ReceiptError, match='changed'):
        light.build(ds, refs)
    source['role'] = 'grid'
    with pytest.raises(receipts.ReceiptError, match='pinned public'):
        light.inputs(overview)
    overview.upstream['select']['outputs'] = []
    with pytest.raises(receipts.ReceiptError, match='does not attest'):
        light.inputs(overview)


@pytest.mark.parametrize('target', ['selection', 'manifest'])
def test_nonpublic_source_is_refused_at_either_boundary(overview, target):
    if target == 'selection':
        path, key = overview.region.dir / 'select/selection.json', 'files'
    else:
        path, key = overview.region.dir / 'mosaic/public/manifest.json', 'sources'
    doc = json.loads(path.read_bytes())
    doc[key][0]['rights_class'] = 'restricted'
    path.write_text(json.dumps(doc))
    with pytest.raises(receipts.ReceiptError, match='pinned public'):
        light.inputs(overview)


def test_cannot_use_a_different_mosaic_grid_or_unknown_code(overview):
    _, refs = light.inputs(overview)
    grid, count, files = refs
    with rio.open(tiles.elevation(overview)) as ds:
        with pytest.raises(receipts.ReceiptError, match='missing from the manifest'):
            light.build(ds, (grid, count - 1, files))
        with rio.open(grid, 'r+') as src:
            src.transform = rio.transform.from_origin(5, 480, 10, 10)
        with pytest.raises(receipts.ReceiptError, match='does not match'):
            light.build(ds, refs)


def test_reject_a_third_band_that_is_not_a_contributor(overview):
    source = overview.upstream['select']['inputs'][0]
    with rio.open(source['path'], 'r+') as src:
        src.set_band_description(3, 'Uncertainty')
    source['sha256'] = receipts.sha256_file(source['path'])
    _, refs = light.inputs(overview)
    with rio.open(tiles.elevation(overview)) as ds, pytest.raises(receipts.ReceiptError, match='contributor band'):
        light.build(ds, refs)


def test_rollout_requires_trinidad_and_reviewed_water(overview):
    water, region = overview.args.water, overview.region
    overview.args.water = None
    with pytest.raises(receipts.ReceiptError, match='Trinidad'):
        tiles.plan(overview)
    overview.args.water = water
    overview.region = SimpleNamespace(id='crescent-city', dir=region.dir, record=region.record)
    with pytest.raises(receipts.ReceiptError, match='Trinidad'):
        tiles.plan(overview)


def test_symlink_replacement_is_refused_even_with_the_same_bytes(overview, tmp_path):
    _, refs = light.inputs(overview)
    original = tmp_path / 'original-1.tif'
    same = original.rename(tmp_path / 'replaced.tif')
    original.symlink_to(same)
    with pytest.raises(receipts.ReceiptError, match='symlink'):
        light.inputs(overview)
    with rio.open(tiles.elevation(overview)) as ds, pytest.raises(receipts.ReceiptError, match='symlink'):
        light.build(ds, refs)


def test_only_overview_illumination_changes_in_a_two_worker_render(overview, tmp_path, monkeypatch):
    from rasterio.warp import transform_bounds

    # Without a shore underlay, every native PNG must survive byte-for-byte.
    # Both the coverage sidecar and the set of painted tiles must also survive.
    monkeypatch.setattr(tiles, '_bake_workers', lambda: 2)
    fine = _grid(rio, tmp_path / 'fine.tif', np.full((240, 120), -23., dtype='float32'), (0, 480), 2)
    bounds = transform_bounds('EPSG:3310', 'EPSG:4326', 10, 10, 230, 470)
    _, refs = light.inputs(overview)
    tables = []
    for name, lighting in [('control', None), ('lit', refs)]:
        out = tmp_path / name
        out.mkdir()
        rows = [dict(id='fine', resolution_m=2, path=str(fine), max_zoom=15)]
        tiles._render(tiles.elevation(overview), tmp_path / 'native.json', rows, bounds, out,
                      overview.region.id, style.load().view('baked'), lighting_sources=lighting)
        tables.append(read_tiles(memoryview((out / 'relief.pmtiles').read_bytes())))
    before, after = tables
    assert before.keys() == after.keys() and {13, 14, 15} <= {k[0] for k in before}
    assert any(after[k] != before[k] for k in before if k[0] == 13)
    assert all(after[k] == before[k] for k in before if k[0] > 13)
    assert (tmp_path / 'control/coverage.json').read_bytes() == (tmp_path / 'lit/coverage.json').read_bytes()
