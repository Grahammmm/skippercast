"""ft-v3 overview tiers spend no bytes below half a screen pixel; the native tolerance stays fixed."""
from contextlib import ExitStack
import json

import pytest

pytestmark = pytest.mark.gis
CELL = 4
SIZE = 160
PAD = 10
COMMON = {'source_id': 'wiggle', 'survey_date': '2024-01-01', 'vertical_datum': 'MLLW'}
FORT_BRAGG_LAT = (39.3, 39.6)


@pytest.fixture
def tracer():
    from skippercast import style
    from skippercast.relief import contours

    return contours.producer(), style.load().view('contours')


def wiggle_grid(stack, path, tool):
    """A 4 m UTM grid near Fort Bragg: contours wiggle ~6 m about straight lines, with a dry rock offshore."""
    import numpy as np
    import rasterio
    from pyproj import Transformer
    from rasterio.transform import from_origin
    from rasterio.windows import Window, bounds

    n = SIZE + 2 * PAD
    row, col = np.indices((n, n), dtype='float64')
    depth_ft = 14 + 1.2 * col + 1.2 * np.sin(row / 5)
    elevation = -depth_ft / tool.dc.FEET_PER_M
    elevation[60:72, 120:132] = 2.0  # a dry rock inside the water
    transform = from_origin(430_000, 4_367_000, CELL, CELL)
    target = path / 'depth.tif'
    with rasterio.open(target, 'w', driver='GTiff', crs='EPSG:32610', transform=transform, count=1,
                       width=n, height=n, dtype='float64', nodata=-9999) as ds:
        ds.write(elevation, 1)
    grid = stack.enter_context(rasterio.open(target))
    left, bottom, right, top = bounds(Window(PAD, PAD, SIZE, SIZE), transform)
    ll = Transformer.from_crs('EPSG:32610', 'EPSG:4326', always_xy=True)
    region = {'id': 'wiggle', 'bounds': (*ll.transform(left, bottom), *ll.transform(right, top))}
    return grid, region, elevation, transform


def trace(tool, view, grid, region):
    return list(tool.v3_grid(grid, region, view, COMMON, CELL))


def test_tolerance_is_half_a_pixel_at_the_stop_zoom_then_native():
    from skippercast.relief import contours

    tool = contours.producer()
    bounds = (-123.9, FORT_BRAGG_LAT[0], -123.7, FORT_BRAGG_LAT[1])
    z8, z11 = tool.v3_line_tolerances(11, CELL, bounds), tool.v3_line_tolerances(13, CELL, bounds)
    assert z8[1] == z11[1] == tool.CONTOUR_TOLERANCE_M
    assert 29 < z8[0] < 30 and 7.2 < z11[0] < 7.5  # 256-px tiles at 39.6 N
    assert tool.v3_line_tolerances(None, CELL, bounds) == (tool.CONTOUR_TOLERANCE_M,)
    assert tool.v3_line_tolerances(None, 1, bounds) == (1,)
    # Never coarser than the native tolerance would allow: a deep stop zoom keeps only the native step.
    assert tool.v3_line_tolerances(20, CELL, bounds) == (tool.CONTOUR_TOLERANCE_M,)
    # Farther north, a pixel is smaller.
    assert tool.v3_line_tolerances(11, CELL, (-124.2, 41.7, -124.1, 42.0))[0] < z8[0]


def test_overview_tiers_shed_sub_pixel_vertices_and_native_tier_is_unchanged(tmp_path, tracer, monkeypatch):
    from pyproj import Transformer
    from rasterio.transform import Affine
    from shapely import hausdorff_distance, transform as transform_geometry
    from shapely.geometry import Point, shape

    tool, view = tracer
    with ExitStack() as stack:
        grid, region, elevation, affine = wiggle_grid(stack, tmp_path, tool)
        after = trace(tool, view, grid, region)
        tolerances = tool.v3_line_tolerances
        native = lambda stop, cell, bounds: (min(cell, tool.CONTOUR_TOLERANCE_M),)  # noqa: E731 - native step
        monkeypatch.setattr(tool, 'v3_line_tolerances', native)
        before = trace(tool, view, grid, region)

    assert [f['id'] for f in after] == [f['id'] for f in before]
    assert [f['properties'] for f in after] == [f['properties'] for f in before]
    tiers = {f['properties']['tier'] for f in after}
    assert tiers == {'z8', 'z11', 'z13'}
    to_xy = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True)
    water = elevation < 0
    squares = water[:-1, :-1] & water[:-1, 1:] & water[1:, :-1] & water[1:, 1:]
    footprint = tool.polygons(squares, affine @ Affine.translation(0.5, 0.5)).buffer(1e-6)
    vertices = {'z8': [0, 0], 'z11': [0, 0]}
    for old, new in zip(before, after, strict=True):
        p = new['properties']
        if 'maxzoom' not in p:
            assert json.dumps(new, sort_keys=True) == json.dumps(old, sort_keys=True), new['id']
            continue
        a, b = (transform_geometry(shape(f['geometry']), to_xy.transform, interleaved=False) for f in (old, new))
        first = tolerances(p['maxzoom'], CELL, region['bounds'])[0]
        # Moved by at most the overview step (plus the native step the old line already took), never out of water.
        assert hausdorff_distance(a, b, densify=0.25) <= first + tool.CONTOUR_TOLERANCE_M + 0.1, new['id']
        assert footprint.covers(b), new['id']
        assert len(new['geometry']['coordinates']) == len(old['geometry']['coordinates']), new['id']
        for line_old, line_new in zip(a.geoms, b.geoms):
            # Both trace endpoints and the intersections with the region clip are pinned.
            for i in (0, -1):
                assert Point(line_old.coords[i]).distance(Point(line_new.coords[i])) < 1e-6, new['id']
        vertices[p['tier']][0] += sum(map(len, old['geometry']['coordinates']))
        vertices[p['tier']][1] += sum(map(len, new['geometry']['coordinates']))
    # Most sub-pixel vertices still go, even with the extra vertices pinned at region crossings.
    assert vertices['z8'][1] * 3 < vertices['z8'][0], vertices
    assert vertices['z11'][1] * 2 < vertices['z11'][0], vertices


def test_overview_preserves_shallow_boundary_crossing(tmp_path, tracer, monkeypatch):
    import rasterio
    from pyproj import Transformer
    from shapely import get_num_geometries, hausdorff_distance, transform as transform_geometry
    from shapely.geometry import shape

    tool, view = tracer
    path, region = _grid(tmp_path, tool, 'west-arc')
    to_xy = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True)

    def projected(features):
        return {f['properties']['tier']: transform_geometry(shape(f['geometry']), to_xy.transform, interleaved=False)
                for f in features if f['properties']['depth_ft'] == 60}

    limit = tool.v3_line_tolerances(11, CELL, region['bounds'])[0]
    with rasterio.open(path) as grid:
        actual = projected(trace(tool, view, grid, region))
        monkeypatch.setattr(tool, 'v3_line_tolerances', lambda stop, cell, bounds: (0,))
        reference = projected(trace(tool, view, grid, region))
    assert reference['z8'].length > 200  # The fixture must actually have a substantial visible arc.
    assert actual.keys() == reference.keys()
    assert get_num_geometries(actual['z8']) == get_num_geometries(reference['z8'])
    assert hausdorff_distance(actual['z8'], reference['z8'], densify=0.25) <= limit


def test_collection_records_the_line_tolerance(tracer):
    tool, view = tracer
    doc = tool.v3_collection({'id': 'wiggle', 'bounds': [-123.9, 39.3, -123.7, 39.6]}, view, [], [], [])
    tolerance = doc['provenance']['line_tolerance']
    assert tolerance['native_m'] == 3
    # The published metadata must not claim that changing the native shortcut guard leaves the shape unchanged.
    assert 'The native tier is unchanged' not in tolerance['note']
    assert 'native and overview shortcuts preserve the side of shallow cells in the raster frame' in tolerance['note']
    assert ('Shortcuts only between vertices strictly inside the region; every segment touching the region edge '
            'is kept, so published part count and edge crossings equal the unsimplified trace.') in tolerance['note']


def _grid(path, tool, variant):
    """A 4 m UTM grid near 39.4 N whose contours cross the region clip in the way `variant` names."""
    import numpy as np
    import rasterio
    left, top, size = 430_000, 4_367_000, 260
    from pyproj import Transformer
    from rasterio.transform import from_origin

    rows, cols = np.indices((size, size), dtype=float)
    to_ll = Transformer.from_crs('EPSG:32610', 'EPSG:4326', always_xy=True)
    lons, lats = to_ll.transform(left + (cols + 0.5) * CELL, top - (rows + 0.5) * CELL)
    west, east, south, north = lons[130, 100], lons[130, 200], lats[220, 100], lats[15, 100]
    region = {'id': f'f28-{variant}', 'bounds': (west, south, east, north)}
    if variant == 'west-arc':
        # PR #3952's returned case: the 60 ft line makes a shallow 230 m excursion inside the west edge.
        offset = 16 * np.exp(-((rows - 120) / 29) ** 2) - 7
        depth = 60 + ((lons - west) * 86_000 - offset) * 0.05
    elif variant == 'north-arc':
        # Transposed: contours run E-W, the 60 ft line makes a shallow excursion inside the north edge.
        offset = 16 * np.exp(-((cols - 150) / 29) ** 2) - 7
        depth = 60 + ((north - lats) * 111_000 - offset) * 0.05
    elif variant == 'rings-and-hug':
        # A Gaussian shoal (closed rings of several sizes, some < 30 m across) plus a line hugging the east edge
        # inside half a pixel, with sub-pixel wiggle everywhere.
        x = (cols + 0.5) * CELL
        y = (rows + 0.5) * CELL
        depth = 50 + (lons - west) * 86_000 * 0.05 + 1.2 * np.sin(y / 5)
        depth -= 45 * np.exp(-(((x - 600) ** 2 + (y - 500) ** 2) / 70 ** 2))
        depth += 2.5 * np.exp(-((x - 200.5 * CELL + 6) / 20) ** 2)  # a N-S ridge 6 m inside the east edge
    else:
        raise ValueError(variant)
    elevation = -depth / tool.dc.FEET_PER_M
    target = path / f'{variant}.tif'
    with rasterio.open(target, 'w', driver='GTiff', crs='EPSG:32610', transform=from_origin(left, top, CELL, CELL),
                       count=1, width=size, height=size, dtype='float64') as ds:
        ds.write(elevation, 1)
    return target, region


def _published(tool, view, grid, region):
    """Published features -> {id: (properties, projected MultiLineString)}."""
    from pyproj import Transformer
    from shapely import transform as transform_geometry
    from shapely.geometry import shape

    to_xy = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True)
    out = {}
    for f in tool.v3_grid(grid, region, view, {**COMMON, 'source_id': 'f28'}, CELL):
        out[f['id']] = (f['properties'], transform_geometry(shape(f['geometry']), to_xy.transform, interleaved=False), f)
    return out


def check_contract(tool, actual, reference, native_only, region):
    """Raise AssertionError naming the first violated clause; return per-tier vertex counts when all hold."""
    from shapely import hausdorff_distance
    from shapely.geometry import Point, Polygon

    assert actual.keys() == reference.keys(), ('K1 feature set', sorted(actual.keys() ^ reference.keys()))
    counts = {}
    for fid, (props, geom, feature) in actual.items():
        _, ref, _ = reference[fid]
        if 'maxzoom' not in props:
            assert json.dumps(feature, sort_keys=True) == json.dumps(native_only[fid][2], sort_keys=True), ('K5 native', fid)
            continue
        limit = tool.v3_line_tolerances(props['maxzoom'], CELL, region['bounds'])[0]
        parts, ref_parts = list(geom.geoms), list(ref.geoms)
        assert len(parts) == len(ref_parts), ('K1 part count', fid, len(parts), len(ref_parts))
        unmatched = list(parts)
        for rp in ref_parts:
            ends = (Point(rp.coords[0]), Point(rp.coords[-1]))
            match = next((p for p in unmatched if Point(p.coords[0]).distance(ends[0]) < 1e-6
                          and Point(p.coords[-1]).distance(ends[1]) < 1e-6), None)
            assert match is not None, ('K2 endpoints', fid, [tuple(e.coords[0]) for e in ends])
            unmatched.remove(match)
            d = hausdorff_distance(match, rp, densify=0.25)
            assert d <= limit + 1e-6, ('K3 bound', fid, d, limit)
            if rp.is_closed or Point(rp.coords[0]).distance(Point(rp.coords[-1])) < 1e-6:
                assert match.is_simple, ('K4 ring non-simple', fid)
                assert len(set(match.coords)) >= 3 and Polygon(match.coords).area > 0, ('K4 ring degenerate', fid)
        t = counts.setdefault(props['tier'], [0, 0])
        t[0] += sum(len(p.coords) for p in ref_parts)
        t[1] += sum(len(p.coords) for p in parts)
    return counts


def _three_runs(tool, view, path, region, monkeypatch):
    import rasterio

    with rasterio.open(path) as grid:
        actual = _published(tool, view, grid, region)
        tolerances = tool.v3_line_tolerances
        monkeypatch.setattr(tool, 'v3_line_tolerances', lambda stop, cell, bounds: (0,))
        reference = _published(tool, view, grid, region)
        monkeypatch.setattr(tool, 'v3_line_tolerances', lambda stop, cell, bounds: (min(cell, tool.CONTOUR_TOLERANCE_M),))
        native_only = _published(tool, view, grid, region)
        monkeypatch.setattr(tool, 'v3_line_tolerances', tolerances)
    return actual, reference, native_only


VARIANTS = ('west-arc', 'north-arc', 'rings-and-hug')


@pytest.mark.parametrize('variant', VARIANTS)
def test_overview_clip_contract_holds(tmp_path, tracer, monkeypatch, variant):
    tool, view = tracer
    path, region = _grid(tmp_path, tool, variant)
    actual, reference, native_only = _three_runs(tool, view, path, region, monkeypatch)
    overview = [fid for fid, (p, _, _) in reference.items() if 'maxzoom' in p]
    assert overview, 'fixture must publish overview features'
    counts = check_contract(tool, actual, reference, native_only, region)
    # The shortening still does its job: overview tiers shed most sub-pixel vertices.
    assert counts['z8'][1] * 2 < counts['z8'][0], counts
    if variant == 'rings-and-hug':
        rings = [p for _, (props, g, _) in reference.items() if 'maxzoom' in props for p in g.geoms if p.is_closed]
        assert rings, 'fixture must publish closed rings'


@pytest.mark.parametrize('variant', ('west-arc', 'north-arc'))
def test_contract_fails_when_the_whole_line_is_simplified_before_the_clip(tmp_path, tracer, monkeypatch, variant):
    """Negative control = the returned 5bfbe42b behaviour, re-installed by treating every vertex as interior."""
    import numpy as np

    tool, view = tracer
    path, region = _grid(tmp_path, tool, variant)
    monkeypatch.setattr(tool, '_v3_interior_runs',
                        lambda line, lonlat, bounds: (np.asarray(line.coords), [(0, len(line.coords))]))
    actual, reference, native_only = _three_runs(tool, view, path, region, monkeypatch)
    with pytest.raises(AssertionError, match=r'K1 feature set.*f28-60ft-z8'):
        check_contract(tool, actual, reference, native_only, region)



def test_simplify_keeps_closed_rings_only_when_exactly_closed():
    """Ring survival relies on shapely's default preserve_topology=True AND on the ring being EXACTLY closed
    (dc.trace: 'a closed ring repeats its first point last'). GEOS keeps >= 4 coords for a closed line, but a ring
    whose closing point differs by one float ulp is an open line and collapses to a zero-length stub."""
    import numpy as np
    from shapely.geometry import LineString

    t = np.linspace(0, 2 * np.pi, 41)[:-1]
    pts = np.c_[10 * np.cos(t), 10 * np.sin(t)]
    exact = LineString(np.vstack([pts, pts[:1]]))
    assert exact.is_closed
    kept = exact.simplify(29.51)
    assert kept.is_closed and kept.is_simple and len(set(kept.coords)) >= 3 and kept.length > 0
    assert exact.simplify(29.51, preserve_topology=False).length == 0  # the variant the tracer must never use
    almost = LineString(np.vstack([pts, pts[:1] + np.array([0.0, 1e-12])]))
    assert not almost.is_closed and almost.simplify(29.51).length < 1e-9  # the hazard dc.trace:229 avoids
