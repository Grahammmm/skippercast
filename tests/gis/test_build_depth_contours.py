"""scripts/build_depth_contours.py on tiny synthetic GeoTIFFs; nothing is written outside tmp_path."""
import importlib.util
import sys

import pytest

from tests._support import ROOT

pytestmark = pytest.mark.gis


def _load_builder():
    spec = importlib.util.spec_from_file_location('build_depth_contours', ROOT / 'scripts/build_depth_contours.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _tif(path, values, x0, y0, cell=2.0, crs='EPSG:32610', dtype='float32', nodata=-9999.0):
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin
    with rasterio.open(path, 'w', driver='GTiff', width=values.shape[1], height=values.shape[0], count=1, dtype=dtype,
                       crs=crs, transform=from_origin(x0, y0, cell, cell), nodata=nodata) as ds:
        ds.write(np.asarray(values, dtype=dtype), 1)
    return path


def _sources(*ids, native=2):
    return {i: {'id': i, 'review_status': 'approved', 'needs': ['bathymetry'], 'name': f'Synthetic {i}',
                'documentation_url': 'https://example.invalid/doc', 'rights': {'attribution': 'Synthetic', 'public_display': 'allowed'},
                'survey_year': 2008, 'vertical_datum': None, 'native_resolution_m': native,
                'reviewed_at': '2026-10-01'} for i in ids}


@pytest.mark.parametrize('ident, publication_allowed, reason', [
    ('usace-ncmp-ca-8482', False, 'publication_allowed is false'),
    ('noaa-morro-bay-topobathy-2022-9630', False, 'publication_allowed is false'),
    ('noaa-bluetopo', None, 'not an approved bathymetry source'),
])
def test_standalone_public_refusal_preserves_morro_legacy_reasons(ident, publication_allowed, reason):
    # The display exception must not leak into the standalone builder's default path.
    pytest.importorskip('rasterio')
    from skippercast.platform.contracts import OWNER_DISPLAY_BASIS

    sources = _sources(ident)
    sources[ident].update(review_status='candidate', publication_allowed=publication_allowed)
    sources[ident]['rights']['owner_public_display'] = {'decision': 'allowed', 'basis': OWNER_DISPLAY_BASIS}
    assert _load_builder().public_refusal(ident, {'source_bindings': {'bathymetry': []}}, sources) == reason


def _run_builder(monkeypatch, grids, sources, *extra, captured=None):
    pytest.importorskip('rasterio')
    bs = _load_builder()
    region = {'id': 'synthetic-bay', 'bounds': [-121.5, 35.0, -120.0, 36.0],
              'source_bindings': {'bathymetry': list(sources)}}
    captured = {} if captured is None else captured
    monkeypatch.setattr(bs, 'load_region', lambda ident: region)
    monkeypatch.setattr(bs, 'load_catalogs', lambda: (None, sources))
    monkeypatch.setattr(bs, 'atomic_json', lambda path, value: captured.update(doc=value, path=path) or {'sha256': '0' * 64, 'bytes': 1})
    argv = ['build_depth_contours.py', '--region', 'synthetic-bay', *extra]
    for ident, path in grids.items():
        argv += ['--grid', f'{ident}={path}']
    monkeypatch.setattr(sys, 'argv', argv)
    bs.main()
    return captured['doc']


def _slope(shape, shallow=-10.0, deep=-60.0):
    import numpy as np
    h, w = shape
    return np.tile(np.linspace(shallow, deep, w), (h, 1))


X0, Y0 = 690_000.0, 3_915_000.0


def test_guard_feet_levels_and_lonlat(tmp_path, monkeypatch):
    a = _tif(tmp_path / 'a.tif', _slope((64, 64)), X0, Y0)
    doc = _run_builder(monkeypatch, {'usgs-a': a}, _sources('usgs-a'))
    depths = sorted(f['properties']['depth_ft'] for f in doc['features'] if f['properties']['kind'] == 'contour')
    assert depths and all(d % 30 == 0 and 30 <= d <= 196 for d in depths)
    lon, lat = doc['features'][0]['geometry']['coordinates'][0][0]
    assert -121.5 < lon < -120.0 and 35.0 < lat < 36.0 and doc['provenance']['units'] == 'ft'


def test_grid_contributing_no_water_block_is_refused(tmp_path, monkeypatch):
    a = _tif(tmp_path / 'a.tif', _slope((64, 64)), X0, Y0)
    b = _tif(tmp_path / 'b.tif', -_slope((64, 64)), X0 + 128, Y0)          # positive-down: no water by this method
    with pytest.raises(SystemExit, match=r"no valid water block: \['usgs-b'\]"):
        _run_builder(monkeypatch, {'usgs-a': a, 'usgs-b': b}, _sources('usgs-a', 'usgs-b'))


def test_same_file_under_two_sources_is_refused(tmp_path, monkeypatch):
    a = _tif(tmp_path / 'a.tif', _slope((64, 64)), X0, Y0)
    with pytest.raises(SystemExit, match='same file'):
        _run_builder(monkeypatch, {'usgs-a': a, 'usgs-b': a}, _sources('usgs-a', 'usgs-b'))


@pytest.mark.parametrize('cell,native', [(4.0, 2), (2.0, None)])
def test_grid_cell_must_match_reviewed_native_resolution(tmp_path, monkeypatch, cell, native):
    a = _tif(tmp_path / 'a.tif', _slope((32, 32)), X0, Y0, cell=cell)
    with pytest.raises(SystemExit, match='differs from reviewed native_resolution_m'):
        _run_builder(monkeypatch, {'usgs-a': a}, _sources('usgs-a', native=native))


def test_omitted_binding_is_recorded_and_an_unapproved_grid_is_refused_before_any_read(tmp_path, monkeypatch):
    import hashlib
    import numpy as np
    import rasterio
    sources = _sources('usgs-a', 'noaa-x')
    sources['noaa-x']['review_status'] = 'candidate'
    a = _tif(tmp_path / 'a.tif', _slope((64, 64)), X0, Y0)
    doc = _run_builder(monkeypatch, {'usgs-a': a}, sources)
    assert doc['provenance']['sources_omitted'] == [{'source_id': 'noaa-x', 'review_status': 'candidate'}]
    x = _tif(tmp_path / 'x.tif', np.full((8, 8), -20.0), X0, Y0)
    # The builder's sha256 is hashlib.file_digest; both spies are on the modules the builder imports.
    calls = []
    monkeypatch.setattr(rasterio, 'open', lambda *a, **k: calls.append(('open', a)))
    monkeypatch.setattr(hashlib, 'file_digest', lambda *a, **k: calls.append(('sha256', a)))
    with pytest.raises(SystemExit, match='not an approved bathymetry source'):
        _run_builder(monkeypatch, {'usgs-a': a, 'noaa-x': x}, sources)
    assert calls == []


def test_held_output_traces_a_candidate_grid_privately_and_the_default_still_refuses_it(tmp_path, monkeypatch):
    import rasterio
    from skippercast.platform import depth_contours as dc
    sources = _sources('noaa-x')
    sources['noaa-x'].update(review_status='candidate', rights={'attribution': 'Synthetic', 'license': 'CC0-1.0',
                                                                 'public_display': 'allowed'})
    x = _tif(tmp_path / 'x.tif', _slope((64, 64)), X0, Y0)
    captured = {}
    doc = _run_builder(monkeypatch, {'noaa-x': x}, sources, '--held-output', str(tmp_path / 'held.geojson'), captured=captured)
    assert captured['path'] == (tmp_path / 'held.geojson').resolve()
    assert doc['provenance']['publication_held'] is True
    assert doc['provenance']['held_sources'] == [{'source_id': 'noaa-x', 'review_status': 'candidate'}]
    assert any(f['properties']['kind'] == 'contour' for f in doc['features'])
    calls = []
    monkeypatch.setattr(rasterio, 'open', lambda *a, **k: calls.append(a))
    with pytest.raises(SystemExit, match='is not an approved bathymetry source'):
        _run_builder(monkeypatch, {'noaa-x': x}, sources)
    assert calls == []
    with pytest.raises(ValueError, match='are held and cannot be published'):
        dc.check_contours(doc, {'id': 'synthetic-bay', 'bounds': [-121.5, 35.0, -120.0, 36.0],
                                'source_bindings': {'bathymetry': ['noaa-x']}}, sources)


@pytest.mark.parametrize('under_repo', [True, False])
def test_held_output_in_the_repo_or_of_a_restricted_source_is_refused_before_any_read(tmp_path, monkeypatch, under_repo):
    import rasterio
    from skippercast.platform import contracts
    sources = _sources('csumb-x')
    if under_repo:
        monkeypatch.setattr(contracts, 'REPO', tmp_path)
        out, message = tmp_path / 'catalog/x.geojson', 'outside the work tree'
    else:
        sources['csumb-x'].update(review_status='restricted', rights={'attribution': 'Synthetic', 'license': 'unresolved'})
        out, message = tmp_path / 'held.geojson', 'cannot be traced, even held: restricted, licence unresolved'
    x = _tif(tmp_path / 'x.tif', _slope((64, 64)), X0, Y0)
    calls, captured = [], {}
    monkeypatch.setattr(rasterio, 'open', lambda *a, **k: calls.append(a))
    with pytest.raises(SystemExit, match=message):
        _run_builder(monkeypatch, {'csumb-x': x}, sources, '--held-output', str(out), captured=captured)
    assert calls == [] and captured == {} and not out.exists()


# P5: regular NOAA BAG grids (synthetic, made with the tests/gis/test_seafloor_adapters.py make_bag pattern).
def _bag(tmp_path, name, values, x0, y0, survey='H99999', start='2019-07-14', vertical=None, crs='EPSG:32610'):
    """A regular BAG of `values`; its metadata gains a survey start and, if given, a replacement VERT_CS (h5py)."""
    pytest.importorskip('h5py')
    import h5py
    import numpy as np
    from rasterio.shutil import copy as raster_copy
    path = tmp_path / f'{survey}_{name}_2m.bag'
    raster_copy(_tif(tmp_path / f'{name}.tif', values, x0, y0, crs=crs), path, driver='BAG', VAR_ABSTRACT=f'{survey} synthetic')
    with h5py.File(path, 'r+') as f:
        xml = f['BAG_root/metadata'][:].tobytes().decode('utf-8').rstrip('\0')
        xml = xml.replace('</gmi:MI_Metadata>', f'<gml:beginPosition>{start}</gml:beginPosition></gmi:MI_Metadata>')
        xml = xml.replace('VERT_CS["unknown", VERT_DATUM["unknown", 2000]]', vertical or 'VERT_CS["unknown", VERT_DATUM["unknown", 2000]]')
        del f['BAG_root/metadata']
        f['BAG_root'].create_dataset('metadata', data=np.frombuffer(xml.encode('utf-8'), dtype='S1'))
    return path


def _bag_sources():
    sources = _sources('noaa-bag', native=None)
    sources['noaa-bag'].update(adapter='bag', survey_year=None)
    return sources


def _build(monkeypatch, sources, *args, bounds=(-121.5, 35.0, -120.0, 36.0), setup=None):
    bs = _load_builder()
    region = {'id': 'synthetic-bay', 'bounds': list(bounds), 'source_bindings': {'bathymetry': list(sources)}}
    captured = {}
    monkeypatch.setattr(bs, 'load_region', lambda ident: region)
    monkeypatch.setattr(bs, 'load_catalogs', lambda: (None, sources))
    monkeypatch.setattr(bs, 'atomic_json', lambda path, value: captured.update(doc=value) or {'sha256': '0' * 64, 'bytes': 1})
    if setup:
        setup(bs)
    monkeypatch.setattr(sys, 'argv', ['build_depth_contours.py', '--region', 'synthetic-bay', *args])
    bs.main()
    return captured['doc']


def _lines(doc):
    return [(f['id'], f['properties'].get('depth_ft'), f['geometry']) for f in doc['features']]


def test_bag_traces_like_its_geotiff_and_carries_its_own_date_survey_and_declared_datum(tmp_path, monkeypatch):
    values = _slope((64, 64))
    tif = _tif(tmp_path / 'same.tif', values, X0, Y0)
    want = _build(monkeypatch, _sources('noaa-bag'), '--grid', f'noaa-bag={tif}')
    got = _build(monkeypatch, _bag_sources(), '--grid', f'noaa-bag={_bag(tmp_path, "b", values, X0, Y0)}',
                 '--bag-survey', 'noaa-bag=H99999')
    assert any(f['properties']['kind'] == 'contour' for f in got['features']) and _lines(got) == _lines(want)
    entry = got['provenance']['sources'][0]
    assert (entry['survey_date'], entry['survey_id'], entry['vertical_datum']) == ('2019-07-14', 'H99999', 'unverified source datum')
    assert entry['vertical_datum_source'] == 'bag-metadata' and entry['native_cell_m'] == 2.0
    assert got['provenance']['datum_note'].endswith("BAG surveys: the datum each BAG's metadata declares, copied as declared. "
                                                    'Not converted or certified.')
    assert want['provenance']['datum_note'] == (
        "Depths are below each survey's own vertical datum. The original GeoTIFFs declare none; "
        'the companion USGS report (Open-File Report 2023-1064) names MLLW. Not converted or certified.')


def test_compound_bag_traces_using_its_horizontal_crs(tmp_path, monkeypatch):
    import rasterio
    from pyproj import CRS
    from pyproj.crs import CompoundCRS
    crs = CompoundCRS('UTM + MLLW', [CRS('EPSG:32610'), CRS('EPSG:5866')])
    values = _slope((64, 64))
    path = _bag(tmp_path, 'compound', values, X0, Y0, crs=crs.to_wkt())
    with rasterio.open(path) as grid:
        assert CRS(grid.crs).is_compound
    def check_horizontal(bs):
        check = bs.preflight.check_grid

        def checked(meta, **kwargs):
            assert not CRS(meta['crs_wkt']).is_compound
            assert meta['crs_projected'] and meta['crs_linear_units'] == 'metre'
            return check(meta, **kwargs)
        monkeypatch.setattr(bs.preflight, 'check_grid', checked)

    got = _build(monkeypatch, _bag_sources(), '--grid', f'noaa-bag={path}', '--bag-survey', 'noaa-bag=H99999',
                 setup=check_horizontal)
    tif = _tif(tmp_path / 'projected.tif', values, X0, Y0)
    want = _build(monkeypatch, _sources('noaa-bag'), '--grid', f'noaa-bag={tif}')
    assert _lines(got) == _lines(want)
    assert any(f['properties']['kind'] == 'contour' for f in got['features'])
    assert got['provenance']['horizontal_crs'] == want['provenance']['horizontal_crs']


def test_receipt_shaped_bound_compound_bag_traces_using_source_crs(tmp_path, monkeypatch):
    import rasterio
    from pyproj import CRS
    # NOAA's W00433 shape: the legacy TOWGS84 makes the PROJCS a bound CRS.
    wkt = '''COMPD_CS["NAD83 / UTM zone 11N + MLLW depth",
        PROJCS["NAD83 / UTM zone 11N",
            GEOGCS["NAD83",DATUM["North_American_Datum_1983",
                SPHEROID["GRS 1980",6378137,298.257222101],TOWGS84[0,0,0,0,0,0,0]],
                PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],
            PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],
            PARAMETER["central_meridian",-117],PARAMETER["scale_factor",0.9996],
            PARAMETER["false_easting",500000],PARAMETER["false_northing",0],
            UNIT["metre",1],AUTHORITY["EPSG","26911"]],
        VERT_CS["MLLW depth",VERT_DATUM["Mean Lower Low Water",2000],
            UNIT["metre",1],AXIS["Depth",DOWN]]]'''
    values = _slope((64, 64))
    path = _bag(tmp_path, 'bound-compound', values, X0, Y0, crs=wkt)
    # GDAL's BAG writer can canonicalize NAD83 and drop TOWGS84. Restore the
    # producer's legacy datum binding in the actual BAG metadata, not a mock.
    import h5py
    import numpy as np
    with h5py.File(path, 'r+') as f:
        xml = f['BAG_root/metadata'][:].tobytes().decode('utf-8').rstrip('\0')
        if 'TOWGS84[' not in xml:
            xml = xml.replace('AUTHORITY["EPSG","6269"]]',
                              'TOWGS84[0,0,0,0,0,0,0],AUTHORITY["EPSG","6269"]]')
        del f['BAG_root/metadata']
        f['BAG_root'].create_dataset('metadata', data=np.frombuffer(xml.encode('utf-8'), dtype='S1'))
    with rasterio.open(path) as grid:
        compound = CRS(grid.crs)
        assert compound.is_compound and compound.sub_crs_list[0].is_bound

    def check_horizontal(bs):
        check = bs.preflight.check_grid

        def checked(meta, **kwargs):
            horizontal = CRS(meta['crs_wkt'])
            assert not horizontal.is_compound and not horizontal.is_bound
            assert horizontal.equals(CRS('EPSG:26911'))
            assert meta['crs_projected'] and meta['crs_linear_units'] == 'metre'
            return check(meta, **kwargs)
        monkeypatch.setattr(bs.preflight, 'check_grid', checked)

    bounds = (-116, 35, -114, 36)
    got = _build(monkeypatch, _bag_sources(), '--grid', f'noaa-bag={path}', '--bag-survey', 'noaa-bag=H99999',
                 bounds=bounds, setup=check_horizontal)
    tif = _tif(tmp_path / 'nad83.tif', values, X0, Y0, crs='EPSG:26911')
    want = _build(monkeypatch, _sources('noaa-bag'), '--grid', f'noaa-bag={tif}', bounds=bounds)
    assert _lines(got) == _lines(want)
    assert any(f['properties']['kind'] == 'contour' for f in got['features'])
    assert got['provenance']['horizontal_crs'] == 'EPSG:26911'
    assert got['provenance']['sources'][0]['vertical_datum'] == 'Mean Lower Low Water'


def test_bag_reads_are_clipped_to_the_region_with_no_survey_edge_along_the_clip(tmp_path, monkeypatch):
    from pyproj import Transformer
    lon = lambda x: Transformer.from_crs('EPSG:32610', 'EPSG:4326', always_xy=True).transform(x, Y0 - 128)[0]  # noqa: E731
    path = _bag(tmp_path, 'wide', _slope((128, 1256)), X0, Y0)       # 2,512 m wide: 2 km past the clipped east bound

    def edge_along(doc, east):
        edges = [ln for f in doc['features'] if f['properties']['kind'] == 'survey-edge' for ln in f['geometry']['coordinates']]
        return any(abs(a[0] - b[0]) < 1e-4 and abs(a[1] - b[1]) > 5e-4 and a[0] > east - 5e-4
                   for ln in edges for a, b in zip(ln, ln[1:]))
    args = ('--grid', f'noaa-bag={path}', '--bag-survey', 'noaa-bag=H99999')
    assert edge_along(_build(monkeypatch, _bag_sources(), *args), lon(X0 + 2512))     # control: the grid's own east edge
    east = lon(X0 + 512)
    doc = _build(monkeypatch, _bag_sources(), *args, bounds=(-121.5, 35.0, east, 36.0))
    points = [pt for f in doc['features'] for ln in f['geometry']['coordinates'] for pt in ln]
    assert any(f['properties']['kind'] == 'contour' for f in doc['features'])
    assert max(p[0] for p in points) <= east and not edge_along(doc, east)


@pytest.mark.parametrize('case,message', [('vr', 'overview rejected'), ('no-survey', 'needs --bag-survey'),
                                          ('twice', 'given twice'), ('ellipsoid', 'ellipsoid-referenced BAG'),
                                          ('preflight', 'preflight refused: pixels'), ('control', None)])
def test_bag_refusals_come_before_any_read(tmp_path, monkeypatch, case, message):
    import functools
    import h5py
    import numpy as np
    from rasterio.io import DatasetReader
    ellipsoid = 'VERT_CS["WGS 84 ellipsoidal height", VERT_DATUM["World Geodetic System 1984 ellipsoid", 2002]]'
    path = _bag(tmp_path, 'b', _slope((64, 64)), X0, Y0, vertical=ellipsoid if case == 'ellipsoid' else None)
    if case == 'vr':
        with h5py.File(path, 'r+') as f:
            f['BAG_root'].create_dataset('varres_refinements', data=np.zeros((1, 2)))
    args = ['--grid', f'noaa-bag={path}'] + ([] if case == 'no-survey' else ['--bag-survey', 'noaa-bag=H99999'])
    args += ['--grid', f'noaa-bag={path}'] if case == 'twice' else []
    # The first strip of this 64 x 64 grid is 4,096 native pixels, over a cap lowered to 1,000.
    cap = None if case != 'preflight' else (
        lambda bs: monkeypatch.setattr(bs.preflight, 'check_grid', functools.partial(bs.preflight.check_grid, max_pixels=1000)))
    reads, read = [], DatasetReader.read
    monkeypatch.setattr(DatasetReader, 'read', lambda self, *a, **k: reads.append(self.name) or read(self, *a, **k))
    if message is None:
        _build(monkeypatch, _bag_sources(), *args, setup=cap)
        assert reads
        return
    with pytest.raises(SystemExit, match=message):
        _build(monkeypatch, _bag_sources(), *args, setup=cap)
    assert reads == []


def test_grids_of_two_declared_datums_meeting_at_a_seam_leave_the_straddling_blocks_a_gap(tmp_path, monkeypatch):
    a = _tif(tmp_path / 'a.tif', _slope((64, 60)), X0, Y0)                # ends 8 m into block column 7
    b = _tif(tmp_path / 'b.tif', _slope((64, 64)), X0 + 120, Y0)          # starts there
    supported = {}
    for datum in ('MLLW', 'NAVD88'):
        sources = _sources('usgs-a', 'usgs-b')
        sources['usgs-a']['vertical_datum'], sources['usgs-b']['vertical_datum'] = 'MLLW', datum
        doc = _run_builder(monkeypatch, {'usgs-a': a, 'usgs-b': b}, sources)
        supported[datum] = [s['supported_blocks'] for s in doc['provenance']['sources']]
    # One datum: the 8 seam blocks merge native cells and count. Two datums: they are a gap, never a mean.
    assert supported == {'MLLW': [64, 56], 'NAVD88': [56, 56]}


@pytest.mark.parametrize('complete_middle', [True, False])
def test_cross_datum_block_prefers_a_complete_grid_over_early_partial_cells(tmp_path, complete_middle):
    from contextlib import ExitStack
    import numpy as np
    import rasterio
    bs = _load_builder()
    early = np.full((8, 8), -9999.0)
    early[0, 0] = -10
    middle = np.full((8, 8), -20.0)
    if not complete_middle:
        middle[0, 0] = -9999
    late = np.full((8, 8), -30.0)
    late[0, 0] = -9999  # The first datum's group completes only by merging partial grids.
    paths = [_tif(tmp_path / f'{i}.tif', a, X0, Y0) for i, a in enumerate((early, middle, late))]
    lattice = (X0, Y0, 1, 1)
    with ExitStack() as stack:
        grids = [stack.enter_context(rasterio.open(p)) for p in paths]
        depth, owner = bs.merged_blocks(grids, lattice, [bs.native_offsets(g, lattice) for g in grids],
                                        [(8, 'MLLW'), (8, 'NAVD88'), (8, 'MLLW')])
    assert owner[0, 0] == (1 if complete_middle else 2)
    metres = 20 if complete_middle else (10 + 63 * 30) / 64
    assert depth[0, 0] == pytest.approx(metres * bs.dc.FEET_PER_M)


def test_output_writes_the_approved_only_collection_outside_the_tree(tmp_path, monkeypatch):
    from skippercast.platform import depth_contours as dc
    sources = _sources('usgs-a')
    a = _tif(tmp_path / 'a.tif', _slope((64, 64)), X0, Y0)
    captured = {}
    doc = _run_builder(monkeypatch, {'usgs-a': a}, sources, '--output', str(tmp_path / 'out.geojson'), captured=captured)
    assert captured['path'] == (tmp_path / 'out.geojson').resolve()
    assert 'publication_held' not in doc['provenance'] and 'held_sources' not in doc['provenance']
    assert any(f['properties']['kind'] == 'contour' for f in doc['features'])
    dc.check_contours(doc, {'id': 'synthetic-bay', 'bounds': [-121.5, 35.0, -120.0, 36.0],
                            'source_bindings': {'bathymetry': ['usgs-a']}}, sources)


def test_output_in_the_repo_is_refused_before_any_read(tmp_path, monkeypatch):
    import rasterio
    from skippercast.platform import contracts
    monkeypatch.setattr(contracts, 'REPO', tmp_path)
    out = tmp_path / 'catalog/x.geojson'
    a = _tif(tmp_path / 'a.tif', _slope((64, 64)), X0, Y0)
    calls, captured = [], {}
    monkeypatch.setattr(rasterio, 'open', lambda *a, **k: calls.append(a))
    with pytest.raises(SystemExit, match='Output must be outside the work tree'):
        _run_builder(monkeypatch, {'usgs-a': a}, _sources('usgs-a'), '--output', str(out), captured=captured)
    assert calls == [] and captured == {} and not out.exists()


def test_output_and_held_output_are_mutually_exclusive(tmp_path, monkeypatch, capsys):
    import rasterio
    a = _tif(tmp_path / 'a.tif', _slope((64, 64)), X0, Y0)
    calls, captured = [], {}
    monkeypatch.setattr(rasterio, 'open', lambda *a, **k: calls.append(a))
    with pytest.raises(SystemExit) as info:
        _run_builder(monkeypatch, {'usgs-a': a}, _sources('usgs-a'), '--output', str(tmp_path / 'o.geojson'),
                     '--held-output', str(tmp_path / 'h.geojson'), captured=captured)
    assert info.value.code == 2 and 'not allowed with argument' in capsys.readouterr().err
    assert calls == [] and captured == {}


def _ec(path, codes, tags=None, hint=None, x0=X0):
    """An EC provenance raster (uint8 codes, EC_VERSION tag) and, with `hint`, the shoal_hint.tif beside it."""
    import rasterio
    for p, values, dtype in ((path, codes, 'uint8'), (path.with_name('shoal_hint.tif'), hint, 'float32')):
        if values is not None:
            with rasterio.open(_tif(p, values, x0, Y0, dtype=dtype, nodata=None), 'r+') as ds:
                ds.update_tags(**({'EC_VERSION': '1.0'} if tags is None else tags))
    return path


def test_provenance_cuts_contours_into_class_runs_and_draws_unresolved_areas(tmp_path, monkeypatch):
    import numpy as np
    from pyproj import Transformer
    from skippercast.platform import depth_contours as dc
    a = _tif(tmp_path / 'a.tif', _slope((128, 128), shallow=-2.0), X0, Y0)   # 16 x 16 blocks; 30 ft between block cols 1 and 2
    codes, hint = np.full((128, 128), 10), np.full((128, 128), np.nan)
    codes[24:32, 8:16] = 20                       # one filled block (row 3, col 1) on the 30 ft line
    codes[64:80, 8:24] = 30                       # verified 2 x 2 blocks: a square is verified only with four verified corners
    codes[0:8, 64:72], hint[0:8, 64:72] = 41, -3.0  # one unresolved-conflict block on the top edge, off every contour
    prov = _ec(tmp_path / 'provenance.tif', codes, hint=hint)
    monkeypatch.setattr(dc, 'simplify', lambda line, tolerance, scale: [list(p) for p in line])  # compare traced points
    plain = _run_builder(monkeypatch, {'usgs-a': a}, _sources('usgs-a'))
    doc = _run_builder(monkeypatch, {'usgs-a': a}, _sources('usgs-a'), '--provenance', f'usgs-a={prov}')
    runs = [f for s in ('', '-filled', '-verified') for f in doc['features'] if f['id'] == f'usgs-a-30ft{s}']
    assert [f['properties']['provenance'] for f in runs] == ['measured', 'filled', 'verified']
    points = lambda fs: {tuple(p) for f in fs for line in f['geometry']['coordinates'] for p in line}  # noqa: E731
    assert points(runs) == points([f for f in plain['features'] if f['id'] == 'usgs-a-30ft'])
    assert sum(len(f['geometry']['coordinates']) for f in runs) == 5      # measured, filled, measured, verified, measured
    area, = [f for f in doc['features'] if f['properties']['kind'] == 'unresolved-area']
    assert area['id'] == 'usgs-a-unresolved-conflict' and area['geometry']['type'] == 'MultiPolygon' and area['properties'] == {
        'kind': 'unresolved-area', 'reason': 'conflict', 'blocks': 1, 'shoal_hint_ft': 10, 'source_id': 'usgs-a',
        'survey_date': '2008', 'vertical_datum': dc.UNVERIFIED_DATUM}
    # The survey edge runs round the unresolved block (within its 12 m simplification) exactly as round a gap.
    from shapely.geometry import MultiLineString, Point
    to_utm = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True).transform
    edge = lambda d: MultiLineString([[to_utm(*p) for p in line] for f in d['features']  # noqa: E731
                                      if f['properties']['kind'] == 'survey-edge' for line in f['geometry']['coordinates']])
    assert edge(doc).distance(notch := Point(X0 + 136, Y0 - 16)) <= 12.5 and edge(plain).distance(notch) >= 15  # its lower side
    assert (entry := doc['provenance']['sources'][0])['ec_version'] == '1.0' and entry['supported_blocks'] == 255
    assert entry['provenance_counts'] == {'measured': 250, 'filled': 1, 'verified': 4, 'unresolved': 1}
    assert 'never as contours' in doc['provenance']['method'] and 'never as contours' not in plain['provenance']['method']
    assert not any(f['properties']['kind'] == 'unresolved-area' for f in dc.overview_contours(doc)['features'])  # 16 m span


# sha256 of the output JSON, written by the builder before EC5 on these fixtures; without --provenance it must not move.
FROZEN = {'slope': '3046a67e2b992103d4bdac5c02de98419ffead5c69642469e73095494fe73697',
          'seam': '6e1108d81aaad2d0b58d7f8ac4ad1e4ca77d01a419f5c9a4148ecbfd6a4a1476'}


def test_without_provenance_the_output_matches_the_frozen_pre_change_bytes(tmp_path, monkeypatch):
    import hashlib
    import json
    a = _tif(tmp_path / 'a.tif', _slope((128, 128), shallow=-2.0), X0, Y0)
    b = _tif(tmp_path / 'b.tif', _slope((64, 64)), X0 + 248, Y0)
    got = {'slope': _run_builder(monkeypatch, {'usgs-a': a}, _sources('usgs-a')),
           'seam': _run_builder(monkeypatch, {'usgs-a': a, 'usgs-b': b}, _sources('usgs-a', 'usgs-b'))}
    assert {k: hashlib.sha256(json.dumps(v).encode()).hexdigest() for k, v in got.items()} == FROZEN
    for key, grids in [('slope', {'usgs-a': a}), ('seam', {'usgs-a': a, 'usgs-b': b})]:
        explicit = _run_builder(monkeypatch, grids, _sources(*grids), '--set', 'v1')
        assert json.dumps(explicit) == json.dumps(got[key])


def _spacing_feature(name, depth, line, *, index=False):
    return {'type': 'Feature', 'id': name, 'geometry': {'type': 'MultiLineString', 'coordinates': [line]},
            'properties': {'depth_m': depth, 'source_id': 'fixture', 'index': index}}


def _pixel_builder(monkeypatch):
    """Exercise the real spacing decision with exact pixel coordinates at the first zoom."""
    from types import SimpleNamespace
    tool = _load_builder()
    projection = SimpleNamespace(transform=lambda x, y: (x, y))
    monkeypatch.setattr(tool, 'Transformer', SimpleNamespace(from_crs=lambda *args, **kwargs: projection))
    monkeypatch.setattr(tool, 'EARTH_CIRCUMFERENCE_M', 256 << 8)
    return tool


@pytest.mark.parametrize('x', [635, 645, 1285])
def test_spacing_checks_both_sides_of_a_split_and_the_final_segment(monkeypatch, x):
    tool = _pixel_builder(monkeypatch)
    coast = [[10 * i, 0] for i in range(130)]
    feature = _spacing_feature('coast', 10, coast, index=True)
    trace = [[x - 1, 1.5], [x + 1, 1.5]]
    minor = _spacing_feature('minor', 11, trace)
    # Closer than 3 px at z8, exactly 3 px at z9. Neither line may be shortened or split in the result.
    out = tool.metre_spacing([minor, feature])
    assert [f['id'] for f in out] == ['minor-z9', 'coast-z8']
    assert [f['geometry']['coordinates'] for f in out] == [[trace], [coast]]
    # A longer line at z9 can intervene even after the earlier spacing conflict clears.
    other = _spacing_feature('longer', 12, [[x - 2, 1.75], [x + 2, 1.75]])
    assert [f['id'] for f in tool.metre_spacing([other, minor, feature])] == ['longer-z9', 'minor-z12', 'coast-z8']


def test_spacing_does_not_repeat_a_permanent_conflict_or_measure_a_whole_coast(monkeypatch):
    tool = _pixel_builder(monkeypatch)
    original = tool.LineString.distance
    calls = []

    def measured(a, b):
        calls.append((len(a.coords), len(b.coords)))
        return original(a, b)

    monkeypatch.setattr(tool.LineString, 'distance', measured)
    coast = _spacing_feature('coast', 10, [[10 * i, 0] for i in range(2049)], index=True)
    crossing = _spacing_feature('crossing', 11, [[645, -1], [645, 1]])
    assert [f['id'] for f in tool.metre_spacing([coast, crossing])] == ['coast-z8']
    assert len(calls) == 1
    assert max(calls[0]) <= 65
    # A same-depth crossing is allowed and must not inherit another invocation's conflict.
    crossing['properties']['depth_m'] = 10
    assert [f['id'] for f in tool.metre_spacing([coast, crossing])] == ['coast-z8', 'crossing-z8']
    assert len(calls) == 1


def test_metre_cli_ramp_reveals_crowded_levels_on_zoom(tmp_path, monkeypatch):
    """The native metre CLI neither rounds levels to feet nor draws neighbours <3 px apart."""
    from shapely import transform
    from shapely.geometry import LineString
    from pyproj import Transformer
    from skippercast import style
    from skippercast.relief import render_config

    coned = 'usgs-coned-ca-8657'
    grid = _tif(tmp_path / 'ramp.tif', _slope((40, 600), shallow=-0.2, deep=-96), X0, Y0, cell=1)
    monkeypatch.setattr(render_config, 'resolve_style', lambda _region: ('nearshore-v1.0.0', style.load()))
    args = ({coned: grid}, _sources(coned, native=1), '--set', 'm-v1', '--output', str(tmp_path / 'contours.json'))
    doc = _run_builder(monkeypatch, *args)
    assert _run_builder(monkeypatch, *args) == doc
    assert doc['provenance']['set'] == 'm-v1' and doc['provenance']['units'] == 'm'
    projected = Transformer.from_crs('EPSG:4326', 'EPSG:3857', always_xy=True)
    lines = [(f['properties'], transform(LineString(line), projected.transform, interleaved=False))
             for f in doc['features'] for line in f['geometry']['coordinates']]
    assert {p['depth_m'] for p, _ in lines} == set(range(1, 11)) | set(range(15, 91, 5))
    assert all(p['tier'] == 'metre' and 'depth_ft' not in p for p, _ in lines)
    for z in (14, 15, 16, 17, 18):
        visible = [geom for p, geom in lines if p['minzoom'] <= z]
        assert 0 < len(visible) <= len(lines)
        assert all(a.distance(b) >= 3 * 40_075_016.686 / (256 << z)
                   for i, a in enumerate(visible) for b in visible[i + 1:])
    assert any(14 < p['minzoom'] <= 18 for p, _ in lines)


@pytest.mark.parametrize('cell', [2, 5, 10])
def test_v2_emits_the_feet_set_at_each_zoom_and_caps_the_shelf(tmp_path, monkeypatch, cell):
    # Same reach at all three native spacings. Deep enough to emit >300 ft if the cap is missing.
    width = 1000 // cell
    grid = _tif(tmp_path / 'shelf.tif', _slope((40, width), shallow=-0.1, deep=-160), X0, Y0, cell=cell)
    doc = _run_builder(monkeypatch, {'shelf': grid}, _sources('shelf', native=cell), '--set', 'v2')
    props = [f['properties'] for f in doc['features'] if f['properties']['kind'] == 'contour']
    z8 = {60, 120, 180, 240, 300}
    z11 = set(range(30, 301, 30))
    z13 = z11 | set(range(10, 101, 10))
    z15 = z13 | ({5, 15, 25} if cell == 2 else set())
    for zoom, expected in [(8, z8), (11, z11), (13, z13), (14, z13), (15, z15)]:
        assert {p['depth_ft'] for p in props if p['minzoom'] <= zoom < p.get('maxzoom', 18)} == expected
    assert {p['depth_ft'] for p in props if p['index']} == {60, 150, 300}
    assert max(p['depth_ft'] for p in props) == 300
    assert all(p['estimated'] is True for p in props)
    assert all(type(f['properties']['index']) is bool and type(f['properties']['minzoom']) is int for f in doc['features'])
    assert doc['provenance']['set'] == 'ft-v2' and doc['provenance']['shelf_limit_ft'] == 300
    if cell == 2:
        assert {p['depth_ft'] for p in props if p['minzoom'] == 15} == {5, 15, 25}
        assert {p['depth_ft'] for p in props if p['minzoom'] == 14} == z13
        assert {p['depth_ft'] for p in props if p.get('maxzoom') == 14} == z13
    else:
        assert all(p['minzoom'] <= 13 and 'maxzoom' not in p for p in props)


def test_v2_native_detail_stops_at_filled_cells_and_does_not_replace_the_coarse_line_there(tmp_path, monkeypatch):
    import numpy as np
    from pyproj import Transformer
    from shapely import transform
    from shapely.geometry import LineString, box

    grid = _tif(tmp_path / 'native.tif', _slope((100, 100), shallow=-0.1, deep=-35), X0, Y0)
    codes = np.full((100, 100), 10)
    codes[40:60, :] = 20  # EC fill covers the full slope within this band, including every contour crossing.
    prov = _ec(tmp_path / 'provenance.tif', codes)
    doc = _run_builder(monkeypatch, {'native': grid}, _sources('native'), '--set', 'v2', '--provenance', f'native={prov}')
    utm = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True)
    fill = box(X0, Y0 - 115, X0 + 200, Y0 - 85)
    native = [f for f in doc['features'] if f['properties']['minzoom'] >= 14]
    assert {f['properties']['depth_ft'] for f in native} >= {5, 15, 25, 30}
    assert all(not transform(LineString(line), utm.transform, interleaved=False).intersects(fill)
               for f in native for line in f['geometry']['coordinates'])
    fallback, = [f for f in doc['features'] if f['properties'].get('depth_ft') == 30
                 and f['properties'].get('provenance') == 'filled' and 'maxzoom' not in f['properties']]
    assert any(transform(LineString(line), utm.transform, interleaved=False).intersects(fill) for line in fallback['geometry']['coordinates'])


@pytest.mark.parametrize('case,message', [
    ('unknown id', 'only for a source given with --grid'), ('size', 'does not match the survey grid'),
    ('transform', 'does not match the survey grid'), ('no tag', 'no EC_VERSION tag'), ('vrt', 'must be a GeoTIFF, got VRT')])
def test_provenance_refusals_come_before_any_read(tmp_path, monkeypatch, case, message):
    import hashlib
    import numpy as np
    import rasterio.shutil
    a = _tif(tmp_path / 'a.tif', _slope((64, 64)), X0, Y0)
    shape, x0, tags = ((32, 32) if case == 'size' else (64, 64)), (X0 + 16 if case == 'transform' else X0), None
    prov = _ec(tmp_path / 'provenance.tif', np.full(shape, 10), tags={} if case == 'no tag' else None, x0=x0)
    if case == 'vrt': rasterio.shutil.copy(prov, prov := tmp_path / 'provenance.vrt', driver='VRT')  # matching, not GTiff
    reads = []
    monkeypatch.setattr(rasterio.io.DatasetReader, 'read', lambda *a, **k: reads.append(a))
    monkeypatch.setattr(hashlib, 'file_digest', lambda *a, **k: reads.append(a))
    with pytest.raises(SystemExit, match=message):
        _run_builder(monkeypatch, {'usgs-a': a}, _sources('usgs-a'), '--provenance',
                     f'{"usgs-x" if case == "unknown id" else "usgs-a"}={prov}')
    assert reads == []


@pytest.mark.parametrize('flip,turn', [(0, 0), (1, 0), (0, 1), (1, 1)])
def test_a_segment_on_an_edge_two_squares_share_keeps_the_class_of_the_square_that_traced_it(flip, turn):
    import numpy as np
    grid, square = np.array([[0., 30., 60.]] * 3)[:, ::-1 if flip else 1], np.array([['filled', 'measured']] * 2)
    (line, cells), = (bs := _load_builder()).dc.trace((grid.T if turn else grid).tolist(), [30], squares=True)[30]
    assert {p[turn] for p in line} == {1.0}  # on the edge between square columns (rows) 0 and 1, traced by the one below 30
    assert [n for n, _ in bs.class_runs(line, cells, square.T if turn else square)] == [['filled', 'measured'][flip]]


@pytest.mark.parametrize('case,measured,areas', [
    ('nodata', 255, [('nodata', 1)]), ('masked', 255, [('nodata', 1)]), ('all unresolved', 0, [('conflict', 256)]),
    ('mixed', 0, [('conflict', 256)]), ('hole another survey measures', 256, []), ('half raster', 128, []), ('empty', 0, None)])
def test_native_nodata_and_unresolved_only_sources_become_areas_and_padding_stays_unowned(tmp_path, monkeypatch, case, measured, areas):
    from contextlib import nullcontext
    import numpy as np
    values = np.full((132, 132), -9999.0) if case == 'empty' else _slope((132, 132))  # 16 x 16 whole blocks, then a 17th
    codes = np.full((132, 132), {'all unresolved': 41, 'mixed': 41, 'empty': 0}.get(case, 10))  # row/column half padding
    named = {'half raster': np.s_[:, :64], 'hole another survey measures': np.s_[32:36, 32:36]}.get(case, np.s_[32, 32])
    values[named], codes[named] = (-9999, 50 if case == 'masked' else 0) if measured else (values[named], codes[named])  # named nodata
    plain = {'usgs-a': _tif(tmp_path / 'a.tif', _slope((128, 192)), X0 - (512 if case == 'mixed' else 256), Y0)}
    grids = {**(plain if case == 'mixed' else {}), 'usgs-b': _tif(tmp_path / 'b.tif', values, X0, Y0),
             **({'usgs-c': plain['usgs-a']} if case.startswith('hole') else {})}  # a later survey measuring b's nodata hole
    with pytest.raises(SystemExit, match='contribute no valid water block') if areas is None else nullcontext():
        doc = _run_builder(monkeypatch, grids, _sources(*grids), '--provenance', f'usgs-b={_ec(tmp_path / "p.tif", codes)}')
    if areas is None: return  # neither valid water nor unresolved evidence: still refused
    found = [(f['id'], f['properties']['reason'], f['properties']['blocks']) for f in doc['features'] if 'reason' in f['properties']]
    assert found == [(f'usgs-b-unresolved-{reason}', reason, n) for reason, n in areas]
    assert doc['provenance']['sources'][list(grids).index('usgs-b')]['provenance_counts'] == {
        'measured': measured, 'filled': 0, 'verified': 0, 'unresolved': sum(n for _, n in areas)}


def _hist_vs_derived(monkeypatch, run):
    from skippercast.platform import depth_contours as dc
    derived = run()
    with monkeypatch.context() as m:
        m.setattr(dc, 'FEET_PER_M', 3.28084)   # explicit historical control
        control = run()
    return dc.FEET_PER_M, derived, control


def test_derived_feet_factor_leaves_collection_bytes_unchanged(tmp_path, monkeypatch):
    import json
    a = _tif(tmp_path / 'a.tif', _slope((128, 128), shallow=-2.0), X0, Y0)
    b = _tif(tmp_path / 'b.tif', _slope((64, 64)), X0 + 248, Y0)
    factor, derived, control = _hist_vs_derived(
        monkeypatch, lambda: _run_builder(monkeypatch, {'usgs-a': a, 'usgs-b': b}, _sources('usgs-a', 'usgs-b')))
    assert factor == 3.28084
    assert {f['properties'].get('depth_ft') for f in derived['features'] if f['properties']['kind'] == 'contour'} >= {30, 60}
    assert any(f['properties']['kind'] == 'survey-edge' for f in derived['features'])
    assert json.dumps(derived) == json.dumps(control)


def test_derived_feet_factor_keeps_shoal_hint_rounding(tmp_path, monkeypatch):
    import numpy as np
    a = _tif(tmp_path / 'a.tif', _slope((128, 128), shallow=-2.0), X0, Y0)
    codes, hint = np.full((128, 128), 10), np.full((128, 128), np.nan)
    codes[0:8, 64:72], hint[0:8, 64:72] = 41, -3.0
    prov = _ec(tmp_path / 'provenance.tif', codes, hint=hint)
    _, derived, control = _hist_vs_derived(monkeypatch, lambda: _run_builder(
        monkeypatch, {'usgs-a': a}, _sources('usgs-a'), '--provenance', f'usgs-a={prov}'))
    hints = [f['properties']['shoal_hint_ft'] for f in derived['features'] if f['properties']['kind'] == 'unresolved-area']
    assert hints == [10] and all(type(h) is int for h in hints)
    assert derived == control


# ft-v3 survey edges (M29): the v3 producers used to emit contours only, so a v1 -> v3 swap dropped the default-view
# "where the reviewed survey grid stops" line. These check the shared edge geometry directly.
UTM = 'EPSG:32610'
V3_REGION = {'id': 'morro-bay', 'bounds': [-122, 34, -120, 36]}


def _v3_edges(areas):
    from skippercast import style
    tool = _load_builder()
    view = style.load().view('contours')
    footprints = [({'source_id': ident, 'survey_date': '2008', 'vertical_datum': 'MLLW'}, [(UTM, area)])
                  for ident, area in areas]
    return tool, view, tool.v3_survey_edges(V3_REGION, view, footprints)


def _utm_lines(feature):
    from pyproj import Transformer
    to_utm = Transformer.from_crs('EPSG:4326', UTM, always_xy=True)
    return [[to_utm.transform(x, y) for x, y in line] for line in feature['geometry']['coordinates']]


def _vertical_runs_near(features, x, tolerance=20, least=100):
    """Edge segments that run north-south within `tolerance` m of easting `x` for at least `least` m."""
    hits = []
    for feature in features:
        for line in _utm_lines(feature):
            for (x1, y1), (x2, y2) in zip(line, line[1:]):
                if abs(x1 - x) < tolerance and abs(x2 - x) < tolerance and abs(y1 - y2) >= least:
                    hits.append(feature['id'])
    return hits


@pytest.mark.parametrize('gap, seam_edge', [(0, False), (4, False), (60, True)])
def test_v3_survey_edge_outlines_surveys_together_and_a_seam_is_not_an_edge(gap, seam_edge):
    from shapely.geometry import box
    x0, y0 = 690000, 3914000
    a = box(x0, y0, x0 + 400, y0 + 400)
    b = box(x0 + 400 + gap, y0, x0 + 800 + gap, y0 + 400)
    _, view, features = _v3_edges([('survey-a', a), ('survey-b', b)])
    assert [f['id'] for f in features] == ['survey-a-edge', 'survey-b-edge']
    for f in features:
        # The client's ft-v3 rule for a non-contour line: first tier's zoom, index false, no maxzoom.
        assert f['properties'] == {'source_id': f['id'][:-5], 'survey_date': '2008', 'vertical_datum': 'MLLW',
                                   'kind': 'survey-edge', 'minzoom': view['contours']['tiers'][0]['min_zoom'],
                                   'index': False}
        assert f['geometry']['type'] == 'MultiLineString'
    # The outer sides are edges of their own survey; a seam (or a gap under the tolerance) is not.
    assert _vertical_runs_near(features, x0) == ['survey-a-edge']
    assert _vertical_runs_near(features, x0 + 800 + gap) == ['survey-b-edge']
    seam = _vertical_runs_near(features, x0 + 400) + _vertical_runs_near(features, x0 + 400 + gap)
    assert bool(seam) is seam_edge
    if seam_edge:
        assert set(seam) == {'survey-a-edge', 'survey-b-edge'}


def test_v3_survey_edge_is_cut_at_the_region_and_short_parts_are_dropped():
    from pyproj import Transformer
    from shapely.geometry import box
    to_ll = Transformer.from_crs(UTM, 'EPSG:4326', always_xy=True)
    tool = _load_builder()
    x0, y0 = 690000, 3914000
    big = box(x0, y0, x0 + 2000, y0 + 2000)
    hole = box(x0 + 900, y0 + 900, x0 + 1000, y0 + 1000)  # 400 m round: an edge
    speck = box(x0 + 1500, y0 + 1500, x0 + 1540, y0 + 1540)  # 160 m round: shorter than EDGE_MIN_LENGTH_M
    west, south = to_ll.transform(x0 + 500, y0 + 500)
    east, north = to_ll.transform(x0 + 1600, y0 + 1600)
    from skippercast import style
    view = style.load().view('contours')
    region = {'id': 'morro-bay', 'bounds': [round(west, 5), round(south, 5), round(east, 5), round(north, 5)]}
    common = {'source_id': 'survey-a', 'survey_date': '2008', 'vertical_datum': 'MLLW'}
    features = tool.v3_survey_edges(region, view, [(common, [(UTM, big.difference(hole).difference(speck))])])
    assert [f['id'] for f in features] == ['survey-a-edge']
    (line,) = features[0]['geometry']['coordinates']
    w, s, e, n = region['bounds']
    assert all(w < x < e and s < y < n for x, y in line)
    # Only the hole's ring: the survey's own outline lies outside the region and the speck is too short.
    xs, ys = zip(*_utm_lines(features[0])[0])
    assert 900 - 13 < min(xs) - x0 and max(xs) - x0 < 1000 + 13 and 900 - 13 < min(ys) - y0 and max(ys) - y0 < 1000 + 13
    assert line[0] == line[-1]
    assert tool.v3_survey_edges(region, view, [(common, [(UTM, big)])]) == []
    assert tool.v3_survey_edges(region, view, [(common, [])]) == []


def test_v3_survey_edge_of_many_measured_blocks_is_fast_and_unchanged():
    # A BlueTopo survey's measured water is ~10^5 separate blocks per tile; GEOS buffering that one multi-polygon ran
    # for hours (san-diego contours, AGE-828). The outline must still be the closed union: blocks 4 m apart close into
    # one area, a block alone stays alone (and is too short to be an edge).
    import time
    from shapely import unary_union
    from shapely.geometry import LineString, box
    x0, y0 = 690000, 3914000
    bay = box(x0, y0, x0 + 1200, y0 + 1200).difference(box(x0 + 500, y0 + 500, x0 + 700, y0 + 700))
    field = [box(x0 + 1500 + 8 * i, y0 + 8 * j, x0 + 1504 + 8 * i, y0 + 8 * j + 4) for i in range(150) for j in range(150)]
    alone = [box(x0 + 40 * i, y0 + 1300, x0 + 40 * i + 8, y0 + 1308) for i in range(30)]
    start = time.monotonic()
    tool, _, features = _v3_edges([('survey-a', unary_union([bay, *field, *alone]))])
    assert time.monotonic() - start < 20  # main took ~50 s here
    assert [f['id'] for f in features] == ['survey-a-edge']
    want = [box(x0, y0, x0 + 1200, y0 + 1200), box(x0 + 500, y0 + 500, x0 + 700, y0 + 700),
            box(x0 + 1500, y0, x0 + 1500 + 8 * 149 + 4, y0 + 8 * 149 + 4)]
    got = [LineString(line) for line in _utm_lines(features[0])]
    assert len(got) == len(want)
    for ring in want:
        assert min(line.hausdorff_distance(ring.exterior) for line in got) < tool.EDGE_TOLERANCE_M


def test_v3_measured_support_counts_only_measured_water_and_never_past_the_grid(tmp_path):
    import numpy as np
    import rasterio
    from shapely.geometry import box
    from skippercast import style
    tool = _load_builder()
    view = style.load().view('contours')
    values = np.tile(np.linspace(-1, -40, 150, dtype='float32'), (100, 1))
    values[:, :10] = 3.0  # land is not survey water
    values[40:60, 70:90] = -9999.0  # no data
    grid = _tif(tmp_path / 'grid.tif', values, X0, Y0, cell=2.0)
    classes = np.full(values.shape, 3, dtype='uint8')
    classes[:, 120:] = 2  # unknown support beyond column 120
    support = tmp_path / 'support.tif'
    with rasterio.open(grid) as ds:
        with rasterio.open(support, 'w', driver='GTiff', count=1, dtype='uint8', height=ds.height, width=ds.width,
                           crs=ds.crs, transform=ds.transform) as out:
            out.write(classes, 1)
    with rasterio.open(grid) as ds, rasterio.open(support) as sup:
        crs, area = tool.v3_measured_support(ds, V3_REGION, view, 2, support=sup)
        assert tool.v3_measured_support(ds, V3_REGION, view, 4, support=sup) is None  # upsampled: never traced
        # No support raster and no EC provenance raster: nothing demonstrates the water was measured (M29 return).
        assert tool.v3_measured_support(ds, V3_REGION, view, 2) is None
        # An EC provenance raster alone is affirmative evidence: its measured cells count, its other cells do not.
        codes = np.full(values.shape, 10)
        codes[:, 120:] = 20  # filled beyond column 120, where the support raster also stops
        (tmp_path / 'ec').mkdir()
        with rasterio.open(_ec(tmp_path / 'ec' / 'provenance.tif', codes)) as prov:
            _, by_ec = tool.v3_measured_support(ds, V3_REGION, view, 2, provenance=prov)
            assert by_ec.bounds[2] == X0 + 240
            _, both = tool.v3_measured_support(ds, V3_REGION, view, 2, support=sup, provenance=prov)
            assert both.symmetric_difference(area).area < 1e-6
        # A strip cap smaller than the window must give the same outline.
        _, strips = tool.v3_measured_support(ds, V3_REGION, view, 2, support=sup, block_max_pixels=150 * 7)
    assert crs == UTM
    left, bottom, right, top = area.bounds
    assert (left, top) == (X0 + 18, Y0) and bottom == Y0 - 200
    assert right == X0 + 240  # stops where support turns unknown, not at the grid's last column
    assert area.contains(area.centroid) and not area.intersects(box(X0 + 150, Y0 - 110, X0 + 170, Y0 - 90))
    assert strips.symmetric_difference(area).area < 1e-6
    unknown = np.full(values.shape, 2, dtype='uint8')
    with rasterio.open(support, 'r+') as out:
        out.write(unknown, 1)
    with rasterio.open(grid) as ds, rasterio.open(support) as sup:
        assert tool.v3_measured_support(ds, V3_REGION, view, 2, support=sup) is None
