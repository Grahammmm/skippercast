"""Offline checks for the contour producer's normalised-input boundary."""
import argparse
import hashlib
import importlib.util
import json
import shutil
import sys

import pytest

from tests._support import ROOT

pytestmark = pytest.mark.gis
SOURCE = 'usgs-point-estero'


@pytest.fixture
def builder(monkeypatch):
    pytest.importorskip('rasterio')
    spec = importlib.util.spec_from_file_location('build_depth_contours', ROOT / 'scripts/build_depth_contours.py')
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    source = {'name': 'Synthetic CSUMB survey', 'review_status': 'approved', 'needs': ['bathymetry'],
              'documentation_url': 'https://example.org/survey', 'survey_year': 2008,
              'native_resolution_m': 2, 'vertical_datum': 'MLLW',
              'rights': {'public_display': 'allowed', 'attribution': 'USGS; CSUMB',
                         'owner_public_display': {'decision': 'allowed',
                                                  'basis': 'G decision 2026-11-18 (owner-accepted risk; revisit when paid)'}}}
    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36], 'source_bindings': {'bathymetry': [SOURCE]}}
    monkeypatch.setattr(module, 'load_catalogs', lambda: ({}, {SOURCE: source}))
    monkeypatch.setattr(module, 'load_region', lambda _: region)

    def run(grid, out, *, sidecar=None, support=None):
        argv = ['build_depth_contours.py', '--region', region['id'], '--set', 'v2',
                '--grid', f'{SOURCE}={grid}', '--output', str(out)]
        if sidecar is not None:
            argv.extend(('--normalized-sidecar', f'{SOURCE}={sidecar}'))
        if support is not None:
            argv.extend(('--normalized-support', f'{SOURCE}={support}'))
        monkeypatch.setattr(sys, 'argv', argv)
        module.main()
        return json.loads(out.read_bytes())

    return run, source


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_grid(path, values, crs, transform):
    import rasterio

    with rasterio.open(path, 'w', driver='GTiff', count=1, dtype='float32', nodata=-9999,
                       height=values.shape[0], width=values.shape[1], crs=crs, transform=transform) as ds:
        ds.write(values, 1)
    return path


@pytest.mark.parametrize('admission, dates, expected', [
    pytest.param('allowed', {}, 'unstated', id='missing-date'),
    pytest.param('allowed', {'survey_year': 2008}, '2008', id='reviewed-year'),
    pytest.param('allowed', {'survey_date': '2024-02-29', 'survey_year': 2008}, '2024-02-29', id='reviewed-date'),
    pytest.param('allowed', {'survey_date': '2023-02-29', 'survey_year': 2008}, None, id='invalid-date'),
    pytest.param('allowed', {'survey_year': 'unstated'}, None, id='invalid-year'),
    pytest.param('cell-cap', {}, None, id='cell-cap'),
    pytest.param('memory-low', {}, None, id='memory-low'),
    pytest.param('memory-unknown', {}, None, id='memory-unknown'),
])
def test_region_trace_admission(tmp_path, monkeypatch, builder, admission, dates, expected):
    # The native guard must not stop a region trace, and refusals must precede mosaic reads.
    # A missing catalog date must not crash the trace; a malformed preferred date must not fall back.
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    from skippercast.platform import depth_contours as dc
    from skippercast.relief import contours, receipts

    tool = contours.producer()
    _, source = builder
    source.pop('survey_year')
    source.update(dates)
    values = np.tile(np.linspace(-1, -100, 20, dtype='float32'), (20, 1))
    crs, transform = 'EPSG:32610', from_origin(690000, 3915000, 10, 10)
    elevation = write_grid(tmp_path / 'elevation.tif', values, crs, transform)
    with rasterio.open(elevation) as grid:
        profile = grid.profile
    with rasterio.open(tmp_path / 'contributor.tif', 'w', **(profile | {'dtype': 'uint16', 'nodata': 0})) as ds:
        ds.write(np.ones(values.shape, dtype='uint16'), 1)
    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36], 'source_bindings': {'bathymetry': [SOURCE]}}
    row = {'id': SOURCE, 'source_id': SOURCE, 'sha256': digest(elevation), 'vertical_datum': 'MLLW'}
    manifest = {'seam_feather': {'feather_m': 0}, 'sources': [{'id': SOURCE, 'code': 1}]}
    job = tool, region, {SOURCE: source}, [(row, elevation, None, None, None)], set(), manifest, tmp_path
    monkeypatch.setattr(tool.preflight, 'MAX_PIXELS', 100)
    monkeypatch.setattr(contours, 'CONTOUR_MAX_CELLS', values.size - (admission == 'cell-cap'))
    monkeypatch.setattr(contours, 'TRACE_BYTES_PER_CELL', 10)
    # Exactly half available is allowed; one byte less must hold rather than consume all available RAM.
    available = None if admission == 'memory-unknown' else 2 * values.size * 10 - (admission == 'memory-low')
    monkeypatch.setattr(contours, '_mem_available', lambda: available)
    if admission == 'allowed':
        if expected is None:
            with pytest.raises(ValueError, match='Invalid reviewed survey date or year'):
                contours.trace(job)
            return
        collection, _ = contours.trace(job)
        assert {f['properties']['source_id'] for f in collection['features']} == {SOURCE}
        assert collection['provenance']['sources'][0]['survey_date'] == expected
        assert {f['properties']['survey_date'] for f in collection['features']} == {expected}
        dc.check_selected_contours(collection, region, {SOURCE: source}, {SOURCE})
        return
    monkeypatch.setattr(contours, 'mosaic_samples', lambda *_: pytest.fail('read mosaic before admission'))
    error, reason = {
        'cell-cap': (ValueError, 'contour mosaic exceeds the cell budget'),
        'memory-low': (receipts.Held, 'contour trace needs'),
        'memory-unknown': (receipts.Held, 'cannot determine MemAvailable'),
    }[admission]
    with pytest.raises(error, match=reason):
        contours.trace(job)


def test_native_detail_keeps_native_window_cap(geographic_twin, monkeypatch):
    # Raising the region cap must not permit a larger native window read.
    import numpy as np

    from skippercast.relief import contours

    tool = contours.producer()
    projected, *_ = geographic_twin
    monkeypatch.setattr(tool.preflight, 'MAX_PIXELS', 99)
    with tool.open_geotiff(projected, normalized=True) as grid:
        with pytest.raises(SystemExit, match='v2 native window exceeds 99 pixels'):
            tool.v2_native(grid, (0, 0, 5), np.ones((2, 2), dtype=bool), None)


@pytest.fixture
def geographic_twin(tmp_path):
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin
    from rasterio.warp import reproject

    crs, transform = 'EPSG:32610', from_origin(690000, 3915000, 2, 2)
    values = np.tile(np.linspace(-1, -120, 100, dtype='float32'), (80, 1))
    projected = write_grid(tmp_path / 'projected.tif', values, crs, transform)
    with rasterio.open(projected) as ds:
        geographic, geo_transform = reproject(ds.read(1), src_transform=ds.transform, src_crs=crs,
                                               src_nodata=-9999, dst_crs='EPSG:4326', dst_nodata=-9999,
                                               dst_resolution=0.000004)
    raw = write_grid(tmp_path / 'original-geographic.tif', geographic[0], 'EPSG:4326', geo_transform)
    twin, _ = reproject(geographic[0], destination=np.empty_like(values), src_transform=geo_transform,
                        src_crs='EPSG:4326', src_nodata=-9999, dst_crs=crs, dst_transform=transform,
                        dst_nodata=-9999)
    normalized = write_grid(tmp_path / 'grid.tif', twin, crs, transform)
    sidecar = tmp_path / 'sidecar.json'
    sidecar.write_text(json.dumps({'schema': 'sc-relief-normalized/1', 'original_sha256': digest(raw),
                                   'original_path': str(raw), 'outputs': {'grid.tif': digest(normalized)},
                                   'units': 'm', 'value_convention': 'elevation_positive_up', 'vertical_datum': 'MLLW',
                                   'crs': crs, 'shape': list(values.shape), 'transform': list(transform)[:6],
                                   'resolution_m': 2}))
    return projected, raw, normalized, sidecar


def write_support(path, grid, interpolated_from_col=None):
    import numpy as np
    import rasterio

    with rasterio.open(grid) as ds:
        classes = np.full((ds.height, ds.width), 3, dtype='uint8')
        if interpolated_from_col is not None:
            classes[:, interpolated_from_col:] = 2
        with rasterio.open(path, 'w', driver='GTiff', count=1, dtype='uint8', height=ds.height, width=ds.width,
                           crs=ds.crs, transform=ds.transform) as out:
            out.write(classes, 1)
    return path


def pin_support(sidecar, support, name='pinned-sidecar.json'):
    """A copy of the normalised sidecar whose receipt pins `support` as outputs['support.tif']."""
    doc = json.loads(sidecar.read_bytes())
    doc['outputs']['support.tif'] = digest(support)
    pinned = sidecar.with_name(name)
    pinned.write_text(json.dumps(doc))
    return pinned


@pytest.mark.parametrize('cell,native,certified', [(2, 2, True), (4, 4, False), (1, 4, True), (1, 1, False), (1, 1, True)])
def test_v3_native_tiers_and_pier(tmp_path, cell, native, certified):
    # Interpolated or merely fine-looking cells cannot acquire fine or pier contours.
    import numpy as np
    from pyproj import Transformer
    from rasterio.transform import from_origin
    from skippercast import style
    from skippercast.relief import contours

    tool = contours.producer()
    view = style.load().view('contours')
    region = {'bounds': [-122, 34, -120, 36]}
    values = np.tile(np.linspace(-0.2, -100, 100, dtype='float32'), (50, 1))
    values[20:30, :] = -9999
    proj = 'EPSG:32610'
    grid = write_grid(tmp_path / 'native.tif', values, proj, from_origin(690000, 3915000, cell, cell))
    mask = write_support(tmp_path / 'support.tif', grid)
    with tool.open_geotiff(grid, normalized=True) as ds, tool.open_geotiff(mask, normalized=True) as support:
        lines = list(tool.v3_grid(ds, region, view, {'source_id': 'synthetic'}, native,
                                  support=support if certified else None, certified=certified))
    if native > cell:
        assert not lines
        return
    props = [f['properties'] for f in lines]
    assert {p['tier'] for p in props} == ({'z8', 'z11', 'z13'} | ({'z15'} if cell <= 2 else set())
                                           | ({'pier'} if cell == 1 and certified else set()))
    for tier, step, indices in [('z8', 60, {60, 150, 300}), ('z11', 30, {60, 150, 300}),
                                ('z13', 10, set(range(50, 301, 50))), ('z15', 5, set(range(10, 301, 10)))]:
        rows = [p for p in props if p['tier'] == tier]
        if rows:
            assert {p['depth_ft'] for p in rows} == set(range(step, 301, step)) | indices
            assert {p['depth_ft'] for p in rows if p['index']} == indices
    xy = Transformer.from_crs('EPSG:4326', proj, always_xy=True)
    for f in lines:
        for line in f['geometry']['coordinates']:
            ys = [xy.transform(*point)[1] for point in line]
            assert min(ys) > 3915000 - 20 * cell or max(ys) < 3915000 - 30 * cell


@pytest.mark.parametrize('side', [1.0, 1.0000000000000013])
def test_v3_square_pixel_float_noise_keeps_native_tiers(tmp_path, side):
    # GDAL reads every usgs-coned-ca-8658 *_04 original (Southern_California_Topobathy_DEM_1m_A_04 ...) as
    # 1.0000000000000013 x 1.0 m. The exact lattice check refused Santa Barbara's contours stage after 13 h of tiles
    # and would refuse the Channel Islands regions too; the pixel is square within 1e-9, as the spacing pin says.
    import numpy as np
    from rasterio.transform import Affine
    from skippercast import style
    from skippercast.relief import contours

    tool = contours.producer()
    view = style.load().view('contours')
    region = {'bounds': [-122, 34, -120, 36]}
    values = np.tile(np.linspace(-0.2, -100, 100, dtype='float32'), (50, 1))
    grid = write_grid(tmp_path / 'native.tif', values, 'EPSG:32610', Affine(side, 0, 690000, 0, -1.0, 3915000))
    mask = write_support(tmp_path / 'support.tif', grid)
    with tool.open_geotiff(grid, normalized=True) as ds, tool.open_geotiff(mask, normalized=True) as support:
        assert ds.res == (side, 1.0)
        lines = list(tool.v3_grid(ds, region, view, {'source_id': 'synthetic'}, 1, support=support, certified=True))
        area = tool.v3_measured_support(ds, region, view, 1, support=support, certified=True)
    props = [f['properties'] for f in lines]
    assert {p['tier'] for p in props} == {'z8', 'z11', 'z13', 'z15', 'pier'}
    assert {p['native_cell_m'] for p in props} == {1.0}
    assert area is not None and area[1].area > 0


@pytest.mark.parametrize('transform', [(1.0, 0, 690000, 0, -1.5, 3915000), (1.0, 0.1, 690000, 0, -1.0, 3915000)])
def test_v3_non_square_or_rotated_lattice_still_refuses(tmp_path, transform):
    import numpy as np
    from rasterio.transform import Affine
    from skippercast import style
    from skippercast.relief import contours

    tool = contours.producer()
    view = style.load().view('contours')
    region = {'bounds': [-122, 34, -120, 36]}
    values = np.tile(np.linspace(-0.2, -100, 100, dtype='float32'), (50, 1))
    grid = write_grid(tmp_path / 'odd.tif', values, 'EPSG:32610', Affine(*transform))
    mask = write_support(tmp_path / 'support.tif', grid)
    with tool.open_geotiff(grid, normalized=True) as ds, tool.open_geotiff(mask, normalized=True) as support:
        with pytest.raises(ValueError, match='north-up native metre lattice'):
            list(tool.v3_grid(ds, region, view, {'source_id': 'synthetic'}, 1, support=support, certified=True))
        with pytest.raises(ValueError, match='north-up native metre lattice'):
            tool.v3_measured_support(ds, region, view, 1, support=support, certified=True)


def test_standalone_v3_support_alone_does_not_certify_pier(builder, tmp_path, monkeypatch):
    import numpy as np
    from rasterio.transform import from_origin
    from skippercast.relief import contours

    tool = contours.producer()
    _, source = builder
    source['native_resolution_m'] = 1
    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36],
              'source_bindings': {'bathymetry': [SOURCE]}}
    values = np.tile(np.linspace(-0.2, -100, 100, dtype='float32'), (50, 1))
    grid = write_grid(tmp_path / 'grid.tif', values, 'EPSG:32610', from_origin(690000, 3915000, 1, 1))
    support = write_support(tmp_path / 'support.tif', grid)
    monkeypatch.setattr(tool.dc, 'check_contours', lambda *args: None)
    with tool.open_geotiff(grid, normalized=True) as ds:
        doc = tool.v3_cli(region, {SOURCE: source}, [SOURCE], [ds],
                          {SOURCE: {'name': source['name'], 'survey_date': '2008',
                                    'vertical_datum': 'MLLW', 'native_cell_m': 1}},
                          {SOURCE: digest(grid)}, {SOURCE: support}, {}, False)
    tiers = {feature['properties']['tier'] for feature in doc['features'] if feature['properties']['kind'] == 'contour'}
    assert 'z15' in tiers
    assert 'pier' not in tiers


@pytest.mark.parametrize('cap,zoom,native,expect_pier', [(2, 17, True, False), (3, 15, True, False),
                                                        (3, 17, False, False), (3, 17, True, True)])
def test_selected_v3_pier_requires_attested_native_eligibility(builder, tmp_path, cap, zoom, native, expect_pier):
    import numpy as np
    from rasterio.transform import from_origin
    from skippercast import style
    from skippercast.relief import contours

    tool = contours.producer()
    _, source = builder
    source['native_resolution_m'] = 1
    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36]}
    transform = from_origin(690000, 3915000, 1, 1)
    values = np.tile(np.linspace(-0.2, -100, 100, dtype='float32'), (50, 1))
    grid = write_grid(tmp_path / 'grid.tif', values, 'EPSG:32610', transform)
    support = write_support(tmp_path / 'support.tif', grid)
    sidecar = tmp_path / 'sidecar.json'
    sidecar.write_text(json.dumps({'schema': 'sc-relief-normalized/1', 'original_sha256': digest(grid),
                                   'outputs': {'grid.tif': digest(grid), 'support.tif': digest(support)},
                                   'units': 'm', 'value_convention': 'elevation_positive_up',
                                   'vertical_datum': 'MLLW', 'crs': 'EPSG:32610', 'shape': list(values.shape),
                                   'transform': list(transform)[:6], 'resolution_m': 1}))
    row = {'id': 'tile', 'source_id': SOURCE, 'sha256': digest(grid), 'support_sha256': digest(support),
           'value_convention': 'elevation_positive_up', 'vertical_datum': 'MLLW',
           'support_class_cap': cap, 'max_zoom': zoom}
    job = (tool, region, {SOURCE: source}, [(row, grid, sidecar, digest(sidecar), support)],
           {'tile'} if native else set(), None, None)
    doc = contours.trace_v3(job, style.load().view('contours'))
    tiers = {feature['properties']['tier'] for feature in doc['features'] if feature['properties']['kind'] == 'contour'}
    assert 'z15' in tiers
    assert ('pier' in tiers) is expect_pier


def test_metre_selected_coned_original_is_not_mistaken_for_certification(builder, tmp_path):
    import numpy as np
    from rasterio.transform import from_origin
    from skippercast import style
    from skippercast.relief import contours

    _, source = builder
    ident = 'usgs-coned-ca-8657'
    source = {**source, contours.SPACING_MAP: {}}
    source.pop('native_resolution_m', None)
    grid = write_grid(tmp_path / 'coned.tif', np.tile(np.linspace(-0.2, -20, 100, dtype='float32'), (30, 1)),
                      'EPSG:32610', from_origin(690000, 3915000, 1, 1))
    row = {'id': 'coned-tile', 'source_id': ident, 'sha256': digest(grid), 'priority_class': 'compiled',
           'resolution_m': 1, 'support_class_cap': 2, 'value_convention': 'elevation_positive_up',
           'vertical_datum': 'MLLW'}
    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36]}
    view = style.load().view('contours')
    tool = contours.producer()
    entry = (row, grid, None, None, None)
    legacy = contours._trace_v3_grid(tool, view, region, source, set(), entry)
    assert legacy[2] and not legacy[3]  # Unreviewed original spacing still withholds ft-v3.
    metre = contours._trace_v3_grid(tool, view, region, source, set(), entry, metre=True)
    assert metre[3] and all(f['properties']['tier'] == 'metre' for f in metre[3])
    assert metre[4] is None and metre[-1] is None  # No measured edge or coverage evidence.
    bad = ({**row, 'resolution_m': 2}, grid, None, None, None)
    assert not contours._trace_v3_grid(tool, view, region, source, set(), bad, metre=True)[3]


def v3_selected_job(builder, tmp_path, *, convention='elevation_positive_up', native=None, tile_res=None,
                    sidecar_on=True, cell=1, upsample=1, distinct_original=False):
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin
    from skippercast.relief import contours

    tool = contours.producer()
    _, source = builder
    source.pop('native_resolution_m')
    if native is not None:
        source['native_resolution_m'] = native
    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36]}
    transform = from_origin(690000, 3915000, cell, cell)
    values = np.tile(np.linspace(-0.2, -100, 100 // upsample, dtype='float32'), (50 // upsample, 1))
    if convention == 'depth_positive_down':
        values = -values
    original = None
    if distinct_original or upsample != 1:
        original = write_grid(tmp_path / 'original.tif', values, 'EPSG:32610',
                              from_origin(690000, 3915000, cell * upsample, cell * upsample))
        # Even at the same spacing and with identical samples, normalization can change the bytes.
        with rasterio.open(original, 'r+') as dataset:
            dataset.update_tags(product='synthetic original')
    if upsample != 1:
        values = values.repeat(upsample, axis=0).repeat(upsample, axis=1)
    grid = write_grid(tmp_path / 'grid.tif', values, 'EPSG:32610', transform)
    support = write_support(tmp_path / 'support.tif', grid)
    row = {'id': 'tile', 'source_id': SOURCE, 'sha256': digest(grid), 'support_sha256': digest(support),
           'value_convention': convention, 'vertical_datum': 'MLLW', 'support_class_cap': 3, 'max_zoom': 17}
    if tile_res is not None:
        row['resolution_m'] = tile_res
    sidecar = pin = support_in = None
    if sidecar_on:
        sidecar = tmp_path / 'sidecar.json'
        sidecar.write_text(json.dumps({'schema': 'sc-relief-normalized/1', 'original_sha256': digest(original or grid),
                                       'outputs': {'grid.tif': digest(grid), 'support.tif': digest(support)},
                                       'units': 'm', 'value_convention': 'elevation_positive_up',
                                       'vertical_datum': 'MLLW', 'crs': 'EPSG:32610', 'shape': list(values.shape),
                                       'transform': list(transform)[:6], 'resolution_m': cell}))
        pin, support_in = digest(sidecar), support
    else:
        row['support_sha256'] = None
    return tool, (tool, region, {SOURCE: source}, [(row, grid, sidecar, pin, support_in)], set(), None, None)


def test_v3_positive_down_matches_positive_up(builder, tmp_path):
    from skippercast import style
    from skippercast.relief import contours

    view = style.load().view('contours')
    docs = {}
    for convention in ('elevation_positive_up', 'depth_positive_down'):
        folder = tmp_path / convention
        folder.mkdir()
        _, job = v3_selected_job(builder, folder, convention=convention, native=1, sidecar_on=False)
        docs[convention] = contours.trace_v3(job, view)
    up, down = (sorted(docs[c]['features'], key=lambda f: f['id']) for c in docs)
    assert up
    assert [(f['id'], f['geometry'], f['properties'].get('depth_ft'), f['properties'].get('tier')) for f in up] == \
           [(f['id'], f['geometry'], f['properties'].get('depth_ft'), f['properties'].get('tier')) for f in down]


@pytest.mark.parametrize('dates, expected', [({'survey_year': None}, 'unstated'),
                                             ({'survey_date': '2011-05-06'}, '2011-05-06'),
                                             ({}, '2008')])
def test_v3_survey_date_follows_selected_survey_date(builder, tmp_path, dates, expected):
    # Contract: v3 reads the date via dc.selected_survey_date, so a source with no survey_year
    # (every Morro source) is 'unstated' instead of KeyError; a reviewed survey_date wins.
    from skippercast import style
    from skippercast.relief import contours
    from skippercast.platform import depth_contours as dc

    _, source = builder
    if dates == {'survey_year': None}:
        source.pop('survey_year')
    else:
        source.update(dates)
    _, job = v3_selected_job(builder, tmp_path, native=1, sidecar_on=False)
    view = style.load().view('contours')
    doc = contours.trace_v3(job, view)
    assert doc['features']
    assert {f['properties']['survey_date'] for f in doc['features']} == {expected}
    assert {s['survey_date'] for s in doc['provenance']['sources']} == {expected}
    dc.check_selected_contours(doc, job[1], job[2], {SOURCE}, view=view)


def test_v3_unknown_value_convention_raises(builder, tmp_path):
    from skippercast import style
    from skippercast.relief import contours

    _, job = v3_selected_job(builder, tmp_path, native=1, sidecar_on=False)
    job[3][0][0]['value_convention'] = 'depth_sideways'
    with pytest.raises(ValueError, match='unknown value_convention'):
        contours.trace_v3(job, style.load().view('contours'))


@pytest.mark.parametrize('sidecar_on,tile_res,upsample', [(True, 1, 2), (False, 1, 1), (True, 2, 1),
                                                         (True, None, 1)])
def test_v3_requires_reviewed_original_resolution(builder, tmp_path, caplog, sidecar_on, tile_res, upsample):
    # A matching tile declaration is not original sampling evidence: the 2 m original is resampled to 1 m.
    from skippercast import style
    from skippercast.relief import contours

    _, job = v3_selected_job(builder, tmp_path, tile_res=tile_res, sidecar_on=sidecar_on, upsample=upsample)
    doc = contours.trace_v3(job, style.load().view('contours'))
    assert doc['features'] == []
    assert doc['provenance']['sources'] == []
    assert doc['provenance']['sources_omitted'] == [{'source_id': SOURCE, 'review_status': 'approved'}]
    assert f'{SOURCE}/tile: missing or invalid reviewed original native resolution' in caplog.text


@pytest.mark.parametrize('binding, value, scalar, emits', [
    ('original', 4, None, True),
    ('missing-entry', 4, None, False),
    ('normalized', 4, None, False),
    ('original', True, None, False),
    ('original', '4', None, False),
    ('original', 0, None, False),
    ('original', float('inf'), None, False),
    ('original', float('nan'), None, False),
    ('malformed-map', 4, None, False),
    ('original', 16, None, False),
    ('missing-entry', 4, 4, False),
    ('scalar', None, 4, True),
    ('scalar', None, None, False),
])
def test_v3_reviewed_original_digest_resolution(builder, tmp_path, caplog, binding, value, scalar, emits):
    # Keep the real geometry/support path: a scalar-only lookup loses the positive; a lookup
    # by selected output hash or a fallback to its 4 m lattice wrongly admits the negatives.
    from skippercast import style
    from skippercast.relief import contours

    _, job = v3_selected_job(builder, tmp_path, cell=4, native=scalar, distinct_original=True,
                             upsample=4 if value == 16 else 1)
    row, grid, _, _, _ = job[3][0]
    job[4].add(row['id'])
    original = digest(tmp_path / 'original.tif')
    normalized = digest(grid)
    assert original != normalized
    if binding != 'scalar':
        key = {'original': original, 'normalized': normalized, 'missing-entry': '0' * 64}.get(binding)
        job[2][SOURCE]['native_resolution_m_by_original_sha256'] = {key: value} if key else [value]

    doc = contours.trace_v3(job, style.load().view('contours'))
    if emits:
        assert len(doc['features']) > 0
        assert doc['provenance']['sources'][0]['sha256'] == original
    else:
        assert doc['features'] == []
        assert doc['provenance']['sources'] == []
        if value != 16:
            assert f'{SOURCE}/tile: missing or invalid reviewed original native resolution' in caplog.text


def test_normalized_twin_retains_original_identity_and_shelf_lines(builder, geographic_twin, tmp_path):
    # A derivative may not replace the original digest, leak its path or move lines in this planar control.
    from pyproj import Transformer
    from shapely import transform
    from shapely.geometry import shape

    run, _ = builder
    projected, raw, normalized, sidecar = geographic_twin
    expected = run(projected, tmp_path / 'control.geojson')
    output = tmp_path / 'twin.geojson'
    support = write_support(tmp_path / 'support.tif', normalized)
    actual = run(normalized, output, sidecar=pin_support(sidecar, support), support=support)
    assert actual['provenance']['sources'][0]['sha256'] == digest(raw)
    assert str(tmp_path) not in output.read_text()
    assert actual['provenance']['set'] == 'ft-v2'
    xy = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True).transform

    def lines(doc):
        return {f['id']: transform(shape(f['geometry']), xy, interleaved=False)
                for f in doc['features'] if f['properties']['kind'] == 'contour'}

    ref, got = lines(expected), lines(actual)
    assert ref and ref.keys() == got.keys()
    assert max(geom.hausdorff_distance(got[ident]) for ident, geom in ref.items()) <= 0.5
    contours = [f['properties'] for f in actual['features'] if f['properties']['kind'] == 'contour']
    assert max(p['depth_ft'] for p in contours) == 300
    assert all(p['source_id'] == SOURCE and p['estimated'] is True and 'name' not in p for p in contours)


@pytest.mark.parametrize('failure', ['registry-excluded', 'different-normalized-bytes'])
def test_derivative_fails_closed(builder, geographic_twin, tmp_path, failure):
    # Neither an owner-basis declaration nor a correct-looking sidecar may override an explicit denial or pin.
    run, source = builder
    _, _, grid, sidecar = geographic_twin
    if failure == 'registry-excluded':
        source['rights']['public_display'] = 'excluded'
        grid = tmp_path / 'must-not-open.tif'
        reason = 'not cleared for public display'
    else:
        doc = json.loads(sidecar.read_bytes())
        doc['outputs']['grid.tif'] = 'b' * 64
        sidecar.write_text(json.dumps(doc))
        reason = 'normalised grid hash mismatch'
    out = tmp_path / 'refused.geojson'
    with pytest.raises(SystemExit, match=reason):
        run(grid, out, sidecar=sidecar)
    assert not out.exists()


def test_original_grid_needs_an_affirmative_public_display_before_any_read(builder, geographic_twin, tmp_path, monkeypatch):
    # Contract: a non-held build of an ORIGINAL (un-normalised) grid publishes only a source whose registry row
    # says public_display 'allowed'. Believable bug: treating a missing public_display as clearance for original
    # grids (only normalised ones were gated), or opening the raster before refusing.
    import rasterio

    run, source = builder
    projected = geographic_twin[0]
    del source['rights']['public_display']
    calls = []
    monkeypatch.setattr(rasterio, 'open', lambda *a, **k: calls.append(a))
    out = tmp_path / 'refused.geojson'
    with pytest.raises(SystemExit, match=f'{SOURCE} is not cleared for public display'):
        run(projected, out)
    assert calls == [] and not out.exists()


def test_standalone_normalized_native_detail_only_over_measured_support(builder, geographic_twin, tmp_path):
    # Protects: the standalone --set v2 --normalized-sidecar path must apply the grid's support.tif like the region
    # stage does. A bug that omits the support raster traces z14+ native detail across cells marked interpolated
    # (class 2); a bug that lets the support be optional silently does the same when the flag is forgotten.
    from pyproj import Transformer

    run, _ = builder
    _, _, normalized, sidecar = geographic_twin
    out = tmp_path / 'unsupported.geojson'
    with pytest.raises(SystemExit, match='needs --normalized-support'):
        run(normalized, out, sidecar=sidecar)
    assert not out.exists()

    cut_col = 50
    xs_of = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True)

    def native_east(doc):
        return max(xs_of.transform(*pt)[0] for f in doc['features'] if f['properties']['kind'] == 'contour'
                   and f['properties']['minzoom'] >= 14 for line in f['geometry']['coordinates'] for pt in line)

    measured = write_support(tmp_path / 'measured.tif', normalized)
    partial_support = write_support(tmp_path / 'partial.tif', normalized, interpolated_from_col=cut_col)
    full = native_east(run(normalized, tmp_path / 'full.geojson', sidecar=pin_support(sidecar, measured, 'full.json'),
                           support=measured))
    partial_sidecar = pin_support(sidecar, partial_support, 'partial.json')
    partial_doc = run(normalized, tmp_path / 'partial.geojson', sidecar=partial_sidecar, support=partial_support)
    partial = native_east(partial_doc)
    cut = 690000 + 2 * cut_col
    assert full > cut + 20
    assert partial <= cut + 2
    # The interpolated side keeps coarse (overview-grade) contours rather than losing its lines.
    assert any(f['properties']['kind'] == 'contour' and f['properties']['minzoom'] < 14
               and max(xs_of.transform(*pt)[0] for line in f['geometry']['coordinates'] for pt in line) > cut + 10
               for f in partial_doc['features'])

    # The support bytes must be the ones the receipt pins. The receipt pins the half-interpolated raster, so an aligned
    # all-measured substitute (which would restore z14+ detail over interpolated cells), a tampered copy of the pinned
    # raster and a receipt with no pin at all are each refused before anything is traced.
    import rasterio

    tampered = tmp_path / 'tampered.tif'
    tampered.write_bytes(partial_support.read_bytes())
    with rasterio.open(tampered, 'r+') as ds:
        classes = ds.read(1)
        classes[:, cut_col:] = 3
        ds.write(classes, 1)
    unpinned = tmp_path / 'unpinned.json'
    doc = json.loads(sidecar.read_bytes())
    doc['outputs'].pop('support.tif', None)
    unpinned.write_text(json.dumps(doc))
    for label, side, support, reason in (('substituted', partial_sidecar, measured, 'differs from the support.tif'),
                                         ('tampered', partial_sidecar, tampered, 'differs from the support.tif'),
                                         ('unpinned', unpinned, measured, 'does not pin')):
        refused = tmp_path / f'{label}.geojson'
        with pytest.raises(SystemExit, match=reason):
            run(normalized, refused, sidecar=side, support=support)
        assert not refused.exists()

    # A support raster that is not cell-for-cell aligned with the grid is refused, not guessed at.
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    shifted = tmp_path / 'shifted.tif'
    with rasterio.open(normalized) as ds, rasterio.open(shifted, 'w', driver='GTiff', count=1, dtype='uint8', height=ds.height,
                                                      width=ds.width, crs=ds.crs, transform=from_origin(690002, 3915000, 2, 2)) as dst:
        dst.write(np.full((ds.height, ds.width), 3, dtype='uint8'), 1)
    with pytest.raises(SystemExit, match='aligned'):
        run(normalized, tmp_path / 'shifted.geojson', sidecar=pin_support(sidecar, shifted, 'shifted.json'), support=shifted)


@pytest.mark.parametrize('downgraded_from_col', [None, 50, 'kit'])
def test_region_stage_preserves_siblings_and_refuses_ineligible_mosaic_cells(tmp_path, monkeypatch, builder, downgraded_from_col):
    # A valid R4 code alone must not admit a denied source, replace native lines, or evict tiles/zone.
    # downgraded_from_col protects: cells the support raster marks interpolated (class 2) in a 2 m normalised
    # grid must not draw z14+ native detail; a bug that ignores support.tif draws it across the whole grid.
    import numpy as np
    import rasterio
    from pyproj import Transformer
    from rasterio.transform import from_origin

    from skippercast.platform import depth_contours as dc
    from skippercast.relief import contours, receipts, render_config

    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36], 'source_bindings': {'bathymetry': ['coarse', 'excluded']}}
    _, source = builder
    source['rights']['license'] = 'public-domain'
    not_cleared = {k: v for k, v in source['rights'].items() if k != 'owner_public_display'}
    sources = {SOURCE: {**source, 'review_status': 'candidate', 'publication_allowed': False},
               'excluded': {**source, 'rights': {**source['rights'], 'public_display': 'excluded'}},
               'unreviewed': {**source, 'publication_allowed': False, 'rights': not_cleared},
               'mbari-lineage': {**source, 'provider': 'Monterey Bay Aquarium Research Institute'},
               'missing-licence': {**source, 'rights': {**source['rights'], 'license': '  '}},
               'unknown-licence': {**source, 'rights': {**not_cleared, 'license': 'Unknown'}},
               'nonpublic': source, 'coarse': {**source, 'rights': not_cleared}}
    monkeypatch.setattr(contours, 'load_region', lambda *_: region)
    monkeypatch.setattr(contours, 'load_catalogs', lambda *_: ({}, sources))
    root = tmp_path / 'repo'
    config = root / 'regions/morro-bay/region.json'
    config.parent.mkdir(parents=True)
    config.write_bytes(receipts.canonical(region))
    (root / 'catalog').mkdir()
    (root / 'catalog/sources.json').write_bytes(receipts.canonical(sources))
    # The CLI uses the checkout for its code digest; only the synthetic registry root is substituted.
    real_producer = contours.producer()
    monkeypatch.setattr(contours, 'producer', lambda: real_producer)
    monkeypatch.setattr(contours, 'repo_root', lambda: root)
    monkeypatch.setattr(render_config, 'repo_root', lambda: root)
    shutil.copytree(ROOT / 'style', root / 'style')
    index_path = root / 'style/index.json'
    index = json.loads(index_path.read_bytes())
    kit = downgraded_from_col == 'kit'
    base_version = index['default']
    if not kit:
        index['default'] = render_config.LEGACY
        index_path.write_bytes(receipts.canonical(index))
    r = receipts.Region(tmp_path / 'out', region['id'])
    crs, x, y = 'EPSG:32610', 690000, 3915000
    native_transform = from_origin(x, y, 2, 2)
    depths = np.tile(np.linspace(-1, -120, 100, dtype='float32'), (200, 1))
    original = write_grid(tmp_path / 'original.tif', depths, crs, native_transform)
    native = write_grid(tmp_path / 'grid.tif', depths + 0.01, crs, native_transform)
    sidecar = tmp_path / 'sidecar.json'
    sidecar.write_bytes(receipts.canonical({'schema': 'sc-relief-normalized/1', 'original_sha256': digest(original),
                                            'outputs': {'grid.tif': digest(native)}, 'units': 'm',
                                            'value_convention': 'elevation_positive_up', 'vertical_datum': 'MLLW',
                                            'crs': crs, 'shape': list(depths.shape), 'resolution_m': 2,
                                            'transform': list(native_transform)[:6]}))
    coarse_cell = 4 if kit else 10
    coarse_count = 200 // coarse_cell
    coarse = write_grid(tmp_path / 'coarse.tif', np.tile(np.linspace(-1, -120, coarse_count, dtype='float32'), (2 * coarse_count, 1)),
                        crs, from_origin(x + 200, y, coarse_cell, coarse_cell))

    support = tmp_path / 'support.tif'
    classes = np.full(depths.shape, 3, dtype='uint8')
    if downgraded_from_col == 50:
        classes[:, downgraded_from_col:] = 2
    with rasterio.open(support, 'w', driver='GTiff', count=1, dtype='uint8', height=classes.shape[0],
                       width=classes.shape[1], crs=crs, transform=native_transform) as ds:
        ds.write(classes, 1)

    if kit:
        normalized = json.loads(sidecar.read_bytes())
        normalized['outputs']['support.tif'] = digest(support)
        sidecar.write_bytes(receipts.canonical(normalized))

    def row(ident, grid):
        return {'id': f'{ident}-tile', 'source_id': ident, 'path': str(grid),
                'sha256': digest(grid) if grid.exists() else 'f' * 64,
                'rights_class': 'public', 'vertical_offset_m': 0, 'vertical_datum': 'MLLW',
                'value_convention': 'elevation_positive_up'}

    rows = [{**row(SOURCE, native), 'support_path': str(support), 'support_sha256': digest(support)},
            row('coarse', coarse), row('excluded', tmp_path / 'never-open.tif'),
            row('unreviewed', tmp_path / 'unreviewed.tif'), row('mbari-lineage', tmp_path / 'mbari.tif'),
            row('missing-licence', tmp_path / 'unlicensed.tif'), row('unknown-licence', tmp_path / 'unknown.tif'),
            {**row('nonpublic', tmp_path / 'nonpublic.tif'), 'rights_class': 'private'}]

    def select(out):
        (out / 'native.json').write_bytes(receipts.canonical(rows[:1]))
        (out / 'sources.json').write_bytes(receipts.canonical({'schema_version': 1, 'scope': 'public', 'sources': rows}))

    def mosaic(out):
        data = np.tile(np.linspace(-1, -120, 20, dtype='float32'), (40, 1))
        block = from_origin(x, y, 10, 10)
        # R4's admitted native strip is deliberately flat here; its actual contour must come from R3.
        depth = write_grid(out / 'elevation.tif', np.hstack((data * 0 - 1, data, data)), crs, block)
        contributor = out / 'contributor.tif'
        with rasterio.open(contributor, 'w', driver='GTiff', width=60, height=40, count=1, dtype='uint16',
                           nodata=0, crs=crs, transform=block) as ds:
            ds.write(np.repeat(np.tile(np.arange(1, 4, dtype='uint16'), (40, 1)), 20, axis=1), 1)
        manifest = {'segment': r.id, 'region_sha256': digest(config),
                    'source_table_sha256': digest(r.dir / 'select/sources.json'), 'units': 'm',
                    'value_convention': 'elevation_positive_up', 'seam_feather': {'feather_m': 40},
                    'sources': [{**value, 'code': i} for i, value in enumerate(rows, 1)],
                    'outputs': {'elevation': {'sha256': digest(depth)}, 'contributor': {'sha256': digest(contributor)}}}
        (out / 'manifest.json').write_bytes(receipts.canonical(manifest))

    select_plan = receipts.Plan([receipts.Input(sidecar, 'normalized-sidecar.json')])
    assert receipts.run_stage(receipts.StageRun(r, 'select', select, 'a' * 64, plan=select_plan)).state == 'ok'
    assert receipts.run_stage(receipts.StageRun(r, 'mosaic', mosaic, 'b' * 64, scope='public',
                                               upstream=[receipts.Ref('select')])).state == 'ok'
    for name in ('tiles', 'zone'):
        def sibling(out):
            (out / 'sentinel').write_text('must survive')
        assert receipts.run_stage(receipts.StageRun(r, name, sibling, 'c' * 64, scope='public',
                                                   target=f'layers/public/{name}')).state == 'ok'
    spec = importlib.util.spec_from_file_location('region_cli', ROOT / 'scripts/relief/region.py')
    assert spec is not None and spec.loader is not None
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
    args = ['contours', '--out', str(tmp_path / 'out'), '--region', r.id]
    assert cli.main(args) == 0
    path = r.receipt_path('contours')
    first = path.read_bytes()
    assert cli.main(args) == 0 and path.read_bytes() == first
    receipt = json.loads(first)
    assert receipt['status'] == 'ok' and receipt['attempt'] == 1 and receipts.check(r, 'contours').done
    if kit:
        # Two admitted grids: one spawned process each gives the single-process trace exactly (AGE-2499).
        ctx = receipts.StageContext(region=r, scope=None, upstream={
            'select': receipts.check(r, 'select').receipt, 'mosaic.public': receipts.check(r, 'mosaic', 'public').receipt})
        contours.plan(ctx)
        traced = {}
        # Room for two workers whatever the runner's MemAvailable (CI runners have < 16 GiB free).
        monkeypatch.setattr(contours, '_mem_available', lambda: 64 * 2**30)
        for workers in ('1', '2'):
            monkeypatch.setenv(contours.CONTOUR_WORKERS_ENV, workers)
            assert contours._contour_workers(2) == int(workers)
            traced[workers] = receipts.canonical(contours.trace_v3(ctx.contour_job, ctx.contour_view))
        assert traced['1'] == traced['2'] and b'"kind":"contour"' in traced['1']
        monkeypatch.delenv(contours.CONTOUR_WORKERS_ENV)
        # Non-contour tokens and style IDs must not invalidate the real StageRun.
        from scripts.style.gen_style import group_digests
        from tests.unit.test_relief_package import inputs as package_inputs, run_package
        from skippercast.relief import package, qa
        default = index['versions'][base_version]
        tokens = json.loads((root / 'style' / default['file']).read_bytes())
        rules = json.loads((root / 'style/groups.json').read_bytes())
        c = default['digests']['contours']
        assert receipt['params'].keys() == {'set', 'refused_sources', 'contours', 'fit_whole_line'}
        assert receipt['params']['contours'] == c and receipt['params']['set'] == 'ft-v3'
        # A lost declaration lookup must not silently put the wrong fitting policy in the receipt.
        declared = json.loads((ROOT / 'catalog/stage-regions.json').read_bytes())['regions']
        assert r.id in declared  # Morro Bay is the declared-region case.
        assert receipt['params']['fit_whole_line'] is (r.id in declared)
        assert receipt['metrics']['style'] == {'built_with': base_version, 'sha256': default['sha256'], 'contours': c}
        assert all('style/' not in item['path'] for item in receipt['inputs'])
        v3 = json.loads((r.dir / 'layers/contours/contours.geojson').read_bytes())
        props = [f['properties'] for f in v3['features'] if f['properties']['kind'] == 'contour']
        assert {p['source_id'] for p in props if p['tier'] == 'z13' and p['depth_ft'] == 10} == {SOURCE, 'coarse'}
        assert {p['source_id'] for p in props if p['tier'] == 'z15' and p['depth_ft'] == 5} == {SOURCE}
        assert set(qa.contour_counts(v3, r.id)) == {'5', '10', '30', '60'}
        package_root = tmp_path / 'package-root'
        shutil.copytree(root, package_root)
        (package_root / 'catalog/relief').mkdir()
        shutil.copyfile(ROOT / 'catalog/relief/pointer.schema.json', package_root / 'catalog/relief/pointer.schema.json')
        catalog = package_root / 'catalog/sources.json'
        catalog.write_bytes(receipts.canonical({'sources': [{'id': 'synthetic-grid', 'review_status': 'approved',
                                                             'rights': {'public_display': 'allowed', 'license': 'public-domain'}}]}))
        monkeypatch.setattr(package, 'repo_root', lambda: package_root)
        _, manifest = package_inputs(r.out_root, style={'built_with': base_version, 'baked': default['digests']['baked']})
        assert run_package(r, manifest) == 0
        before_package = receipts.check(r, 'package').receipt
        assert before_package is not None
        prior = before_package['generation']
        for name in ('paint', 'id', 'baked', 'contours'):
            changed = json.loads(json.dumps(tokens))
            if name == 'paint':
                changed['overlays']['field_opacity_by_zoom'][0][1] += 0.01
            elif name == 'baked':
                changed['shading']['hillshade']['ve_min'] += 0.01
            elif name == 'contours':
                changed['contours']['tiers'][0]['sigma_m'] += 0.01
            version = f'nearshore-{name}'
            file = root / 'style' / f'{version}.json'
            file.write_bytes(receipts.canonical(changed))
            new_entry = {**default, 'file': file.name, 'sha256': digest(file), 'digests': group_digests(changed, rules)}
            index['versions'][version] = new_entry
            index['default'] = version
            index_path.write_bytes(receipts.canonical(index))
            assert cli.main(args) == 0
            if name != 'contours':
                assert path.read_bytes() == first
            else:
                rebuilt = json.loads(path.read_bytes())
                assert rebuilt['generation'] != receipt['generation']
                assert rebuilt['metrics']['style']['contours'] == new_entry['digests']['contours'] != c
                assert run_package(r, manifest) == 0
                after_package = receipts.check(r, 'package').receipt
                assert after_package is not None
                gen = after_package['generation']
                assert gen != prior
                release = json.loads((r.dir / 'release' / gen / 'release.json').read_bytes())
                assert release['style']['contours'] == new_entry['digests']['contours']
        index['default'] = base_version
        index_path.write_bytes(receipts.canonical(index))
        assert cli.main(args + ['--set', 'm-v1']) == 0
        metre_receipt = receipts.check(r, 'contours').receipt
        assert metre_receipt is not None
        assert metre_receipt['params']['set'] == 'm-v1'
        metre = json.loads((r.dir / 'layers/contours/contours.geojson').read_bytes())
        assert metre['provenance']['units'] == 'm' and set(qa.contour_counts(metre, r.id)) >= {'5', '10', '15'}
        # A previous release is a fitting preference, never a source of geometry.
        # Bind its bytes even for this tiny input that needs no compaction.
        old = root / 'catalog/depth-contours/morro-bay.geojson'
        old.parent.mkdir()
        old.write_bytes(receipts.canonical(v3))
        metre_args = args + ['--set', 'm-v1']
        assert cli.main(metre_args) == 0
        pinned = receipts.check(r, 'contours').receipt
        assert pinned['generation'] != metre_receipt['generation']
        assert {'path': str(old), 'role': 'previous-contours', 'sha256': digest(old)} in pinned['inputs']
        assert json.loads((r.dir / 'layers/contours/contours.geojson').read_bytes()) == metre
        old.write_bytes(receipts.canonical(metre))
        assert cli.main(metre_args) == 0
        changed = receipts.check(r, 'contours').receipt
        assert changed['generation'] != pinned['generation']
        assert {'path': str(old), 'role': 'previous-contours', 'sha256': digest(old)} in changed['inputs']
        # Once released, the catalogue holds this stage's own metre output, so it fits against the feet chart the
        # release was fitted against, saved with the release. A rebuild then binds the same prior bytes as before.
        generation = 'e' * 64
        saved = root / 'catalog/depth-reference/morro-bay' / f'{generation}.geojson'
        saved.parent.mkdir(parents=True)
        saved.write_bytes(receipts.canonical(v3))
        (root / 'catalog/relief').mkdir()
        (root / 'catalog/relief/morro-bay.json').write_bytes(receipts.canonical(dict(
            schema='sc-relief-pointer/1', region='morro-bay', private=False, status='reviewed', sources=[],
            previous={'generation': generation})))
        assert cli.main(metre_args) == 0
        released = receipts.check(r, 'contours').receipt
        assert {'path': str(saved), 'role': 'previous-contours', 'sha256': digest(saved)} in released['inputs']
        assert [row for row in released['inputs'] if row['path'] == str(old)] == []
        assert released['outputs'] == pinned['outputs']
        ctx.args = argparse.Namespace(set='m-v1')
        extra = saved.with_name('f' * 64 + '.geojson')
        extra.write_bytes(receipts.canonical(v3))
        with pytest.raises(receipts.ReceiptError, match='released metre contours: expected just the immediately'):
            contours.plan(ctx)
        extra.unlink()
        saved.write_bytes(receipts.canonical(metre))
        with pytest.raises(receipts.ReceiptError, match='saved previous chart is not a feet chart'):
            contours.plan(ctx)
        shutil.rmtree(root / 'catalog/depth-reference')
        shutil.rmtree(root / 'catalog/relief')
        v3['provenance']['region_id'] = 'wrong'
        old.write_bytes(receipts.canonical(v3))
        ctx.args = argparse.Namespace(set='m-v1')
        with pytest.raises(receipts.ReceiptError, match='do not match'):
            contours.plan(ctx)
        old.rename(old.with_suffix('.saved'))
        old.symlink_to(old.with_suffix('.saved'))
        with pytest.raises(receipts.ReceiptError, match='local contour'):
            contours.plan(ctx)
        return
    assert receipt['params'].keys() == {'set', 'refused_sources'}
    assert receipt['params']['set'] == dc.FT_V2
    # Selection may bind the owner-cleared original, but neither a valid mosaic nor an owner marker
    # grants clearance to nonpublic, MBARI, excluded or unlicensed rows.
    assert {entry['source_id']: entry['reason'] for entry in receipt['params']['refused_sources']} == {
        'excluded': 'not cleared for public display', 'unreviewed': 'publication_allowed is false',
        'mbari-lineage': 'MBARI lineage', 'missing-licence': 'licence mismatch',
        'unknown-licence': 'licence mismatch', 'nonpublic': 'not a public selector row'}
    assert receipt['metrics']['mosaic_gap_blocks'] == 12 * 40
    assert all(receipts.check(r, stage, 'public').done for stage in ('tiles', 'zone'))
    assert [row['path'] for row in receipt['outputs']] == [
        'layers/contours/contours-overview.geojson', 'layers/contours/contours.geojson']
    output = r.dir / 'layers/contours/contours.geojson'
    full = json.loads(output.read_bytes())
    dc.check_selected_contours(full, region, sources, {SOURCE, 'coarse'})
    assert full['provenance']['sources_omitted'] == []
    assert {s['source_id']: s['sha256'] for s in full['provenance']['sources']} == {
        SOURCE: digest(original), 'coarse': digest(coarse)}
    assert str(tmp_path) not in output.read_text()
    assert {f['properties']['source_id'] for f in full['features']} == {SOURCE, 'coarse'}
    assert any(f['properties']['source_id'] == SOURCE and f['properties']['minzoom'] >= 14 for f in full['features'])
    inverse = Transformer.from_crs('EPSG:4326', crs, always_xy=True)
    for f in full['features']:
        p = f['properties']
        assert p['estimated'] and p['depth_ft'] <= 300 and 'name' not in p
        if p['source_id'] == 'coarse':
            assert p['minzoom'] < 14
            assert all(x + 239 <= inverse.transform(*pt)[0] <= x + 361
                       for line in f['geometry']['coordinates'] for pt in line)
    if downgraded_from_col is not None:
        cut = x + 2 * downgraded_from_col

        def xs(f):
            return [inverse.transform(*pt)[0] for line in f['geometry']['coordinates'] for pt in line]

        mine = [f for f in full['features'] if f['properties']['source_id'] == SOURCE]
        native_lines = [f for f in mine if f['properties']['minzoom'] >= 14]
        # Measured west cells keep z14+ detail; none appears over interpolated cells (a 2 m cell of tolerance).
        assert native_lines and all(max(xs(f)) <= cut + 2 for f in native_lines)
        # The interpolated east keeps its coarse (overview-grade) lines instead of losing them.
        assert any(f['properties']['minzoom'] < 14 and max(xs(f)) > cut + 10 for f in mine)


@pytest.mark.parametrize('env, memory, expected', [
    ('', 64 * 2**30, 6), ('3', 64 * 2**30, 3), ('9', 64 * 2**30, 5), ('9', 12 * 2**30, 1), ('9', None, 1)])
def test_contour_workers_stay_within_grids_and_memory(monkeypatch, env, memory, expected):
    # Protects (AGE-2499): the per-grid pool never runs more processes than grids or than half of MemAvailable
    # holds at 4 GiB each, and an unreadable MemAvailable falls back to the single-process trace.
    pytest.importorskip('rasterio')
    from skippercast.relief import contours

    monkeypatch.setenv(contours.CONTOUR_WORKERS_ENV, env)
    monkeypatch.setattr(contours.os, 'cpu_count', lambda: 24)
    monkeypatch.setattr(contours, '_mem_available', lambda: memory)
    assert contours._contour_workers(5 if env == '9' else 40) == expected
    for bad in ('0', '-2', 'many'):
        monkeypatch.setenv(contours.CONTOUR_WORKERS_ENV, bad)
        with pytest.raises(ValueError, match='whole number'):
            contours._contour_workers(5)


@pytest.mark.parametrize('license_id', ['unknown', 'Unlicensed', ' unresolved ', 'metadata-review-needed'])
def test_unreviewed_licence_term_needs_the_owner_display_decision(license_id):
    # Protects: the contour gate keeps the release policy's known-licence rule (relief.package._UNKNOWN_LICENSE).
    # A bug that rejects only blank licences lets an approved source with licence `unknown` and no owner
    # clearance feed public contours; the owner's recorded display decision is the only override.
    pytest.importorskip('rasterio')
    from skippercast.relief import contours

    owner = {'decision': 'allowed', 'basis': 'G decision 2026-11-18 (owner-accepted risk; revisit when paid)'}
    plain = {'rights': {'license': license_id}}
    cleared = {'rights': {'license': license_id, 'owner_public_display': owner}}
    assert contours._metadata_refusal(plain) == 'licence mismatch'
    assert contours._metadata_refusal(cleared) is None
    assert contours._metadata_refusal({'rights': {'license': 'public-domain'}}) is None


def test_v3_cli_restores_the_survey_edge_and_keeps_it_in_the_overview(builder, tmp_path):
    # M29: ft-v3 used to emit contours only, so v1's default-view "where the reviewed grid stops" line vanished.
    import numpy as np
    import rasterio
    from pyproj import Transformer
    from rasterio.transform import from_origin
    from skippercast import style
    from skippercast.platform import depth_contours as dc
    from skippercast.relief import contours

    tool = contours.producer()
    _, source = builder
    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36], 'source_bindings': {'bathymetry': [SOURCE]}}
    values = np.tile(np.linspace(-1, -100, 200, dtype='float32'), (150, 1))
    values[50:90, 80:120] = -9999  # an 80 m square with no data inside the survey
    grid = write_grid(tmp_path / 'grid.tif', values, 'EPSG:32610', from_origin(690000, 3915000, 2, 2))
    with tool.open_geotiff(grid, normalized=False) as ds:
        # M29 return: with neither a support raster nor an EC provenance raster nothing shows the water was measured.
        bare = tool.v3_cli(region, {SOURCE: source}, [SOURCE], [ds],
                           {SOURCE: {'name': source['name'], 'survey_date': '2008', 'vertical_datum': 'MLLW',
                                     'native_cell_m': 2}}, {SOURCE: digest(grid)}, {}, {}, False)
        assert any(f['properties']['kind'] == 'contour' for f in bare['features'])
        assert not any(f['properties']['kind'] == 'survey-edge' for f in bare['features'])
        assert 'edge' not in bare['provenance']
    prov = tmp_path / 'provenance.tif'  # every cell EC-measured
    with rasterio.open(prov, 'w', driver='GTiff', count=1, dtype='uint8', height=values.shape[0], width=values.shape[1],
                       crs='EPSG:32610', transform=from_origin(690000, 3915000, 2, 2)) as out:
        out.write(np.full(values.shape, 10, dtype='uint8'), 1)
    with tool.open_geotiff(grid, normalized=False) as ds:
        doc = tool.v3_cli(region, {SOURCE: source}, [SOURCE], [ds],
                          {SOURCE: {'name': source['name'], 'survey_date': '2008', 'vertical_datum': 'MLLW',
                                    'native_cell_m': 2}}, {SOURCE: digest(grid)}, {}, {SOURCE: prov}, False)
    edges = [f for f in doc['features'] if f['properties']['kind'] == 'survey-edge']
    assert [f['id'] for f in edges] == [f'{SOURCE}-edge']
    assert any(f['properties']['kind'] == 'contour' for f in doc['features'])
    view = style.load().view('contours')
    assert edges[0]['properties'] == {'source_id': SOURCE, 'survey_date': '2008', 'vertical_datum': 'MLLW',
                                      'kind': 'survey-edge', 'minzoom': view['contours']['tiers'][0]['min_zoom'],
                                      'index': False}
    assert doc['provenance']['edge']['tolerance_m'] == tool.EDGE_TOLERANCE_M
    dc.check_contours(doc, region, {SOURCE: source})
    to_utm = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True)
    rings = [[to_utm.transform(x, y) for x, y in line] for line in edges[0]['geometry']['coordinates']]
    # The survey's own outline (400 x 300 m) and the no-data square's ring, each within the edge tolerance.
    boxes = sorted((min(x for x, _ in r) - 690000, max(x for x, _ in r) - 690000,
                    3915000 - max(y for _, y in r), 3915000 - min(y for _, y in r)) for r in rings)
    assert len(boxes) == 2
    for got, want in zip(boxes, [(0, 400, 0, 300), (160, 240, 100, 180)]):
        assert all(abs(g - w) <= tool.EDGE_TOLERANCE_M for g, w in zip(got, want)), (got, want)
    overview = dc.overview_contours(doc)
    assert [f for f in overview['features'] if f['properties']['kind'] == 'survey-edge'] == edges


def test_v3_stage_edges_join_a_surveys_tiles_and_skip_withheld_surveys(builder, tmp_path):
    import numpy as np
    from pyproj import Transformer
    from rasterio.transform import from_origin
    from skippercast import style
    from skippercast.platform import depth_contours as dc
    from skippercast.relief import contours

    tool = contours.producer()
    _, source = builder
    source['native_resolution_m'] = 2
    region = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36]}
    values = np.tile(np.linspace(-1, -100, 100, dtype='float32'), (150, 1))
    entries, bare = [], []
    for k, x0 in enumerate((690000, 690200)):  # two abutting 200 m tiles of one survey
        transform = from_origin(x0, 3915000, 2, 2)
        grid = write_grid(tmp_path / f'tile{k}.tif', values, 'EPSG:32610', transform)
        support = write_support(tmp_path / f'support{k}.tif', grid)
        sidecar = tmp_path / f'sidecar{k}.json'
        sidecar.write_text(json.dumps({'schema': 'sc-relief-normalized/1', 'original_sha256': digest(grid),
                                       'outputs': {'grid.tif': digest(grid), 'support.tif': digest(support)},
                                       'units': 'm', 'value_convention': 'elevation_positive_up',
                                       'vertical_datum': 'MLLW', 'crs': 'EPSG:32610', 'shape': list(values.shape),
                                       'transform': list(transform)[:6], 'resolution_m': 2}))
        row = {'id': f'tile{k}', 'source_id': SOURCE, 'sha256': digest(grid), 'support_sha256': digest(support),
               'value_convention': 'elevation_positive_up', 'vertical_datum': 'MLLW'}
        entries.append((row, grid, sidecar, digest(sidecar), support))
        bare.append(({**row, 'support_sha256': None}, grid, None, None, None))
    view = style.load().view('contours')
    doc = contours.trace_v3((tool, region, {SOURCE: source}, entries, set(), None, None), view)
    edges = [f for f in doc['features'] if f['properties']['kind'] == 'survey-edge']
    assert [f['id'] for f in edges] == [f'{SOURCE}-edge']
    dc.check_selected_contours(doc, region, {SOURCE: source}, {SOURCE}, view=view)
    to_utm = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True)
    lines = [[to_utm.transform(x, y) for x, y in line] for line in edges[0]['geometry']['coordinates']]
    xs = [x - 690000 for line in lines for x, _ in line]
    # One outline round both tiles: the outer sides are edges, the seam at 200 m is not.
    assert min(xs) < 15 and max(xs) > 385
    assert not [(a, b) for line in lines for a, b in zip(line, line[1:])
                if abs(a[0] - 690200) < 20 and abs(b[0] - 690200) < 20 and abs(a[1] - b[1]) > 100]
    source.pop('native_resolution_m')  # unknown native resolution: contours and the edge are withheld alike
    withheld = contours.trace_v3((tool, region, {SOURCE: source}, entries, set(), None, None), view)
    assert withheld['features'] == []
    source['native_resolution_m'] = 2
    # M29 return: a tile with no support raster still traces contours but nothing shows it was measured, so no edge.
    unsupported = contours.trace_v3((tool, region, {SOURCE: source}, bare, set(), None, None), view)
    assert any(f['properties']['kind'] == 'contour' for f in unsupported['features'])
    assert not any(f['properties']['kind'] == 'survey-edge' for f in unsupported['features'])
    assert 'edge' not in unsupported['provenance']


def test_morro_compaction_keeps_survey_edges_whole(monkeypatch):
    # Before M29 the whole-line fitter refused any non-contour feature, so a restored edge would stop the stage.
    pytest.importorskip('rasterio')
    from skippercast import style
    from skippercast.platform import depth_contours as dc
    from skippercast.relief import contours

    view = style.load('nearshore-v1.0.0').view('contours')
    region = {'id': 'morro-bay', 'bounds': [0, 0, 1, 1]}
    common = {'survey_date': '2020', 'vertical_datum': 'MLLW', 'source_id': 'a'}
    tier, stop = list(dc.v3_tiers(view, 1, certified=True))[0]
    depth, index = next(iter(dc.v3_levels(tier).items()))
    wide, narrow = [[0.11, 0.1], [0.41, 0.1]], [[0.11, 0.7], [0.21, 0.7]]
    contour = {'type': 'Feature', 'id': 'z', 'geometry': {'type': 'MultiLineString', 'coordinates': [narrow, wide]},
               'properties': {**common, 'kind': 'contour', 'estimated': True, 'native_cell_m': 1, 'tier': tier['name'],
                              'depth_ft': depth, 'index': index, 'minzoom': tier['min_zoom'],
                              **({'maxzoom': stop} if stop is not None else {})}}
    edge = {'type': 'Feature', 'id': 'a-edge',
            'geometry': {'type': 'MultiLineString', 'coordinates': [[[0.5, 0.5], [0.6, 0.5], [0.6, 0.6]], wide]},
            'properties': {**common, 'kind': 'survey-edge', 'minzoom': view['contours']['tiers'][0]['min_zoom'],
                           'index': False}}
    full = {'type': 'FeatureCollection', 'features': [contour, edge], 'provenance': {
        'region_id': 'morro-bay', 'bounds': region['bounds'], 'units': 'ft', 'set': dc.FT_V3,
        'contours': view.digest('contours'), 'shelf_limit_ft': dc.V2_SHELF_LIMIT_FT, 'features': 2,
        'sources': [{**common, 'sha256': '0' * 64}]}}
    sizes = [len(json.dumps(d, ensure_ascii=False, separators=(',', ':')).encode()) + 1
             for d in (full, dc.overview_contours(full))]
    monkeypatch.setattr(dc, 'size_budgets', lambda _: (sizes[0] - 1, sizes[1] - 1))
    compacted, overview, _, metrics = contours._selected_pair(full, region, view)
    assert metrics['compacted'] is True
    assert compacted['features'][1] == edge and overview['features'][1] == edge
    assert len(compacted['features'][0]['geometry']['coordinates']) == 1
