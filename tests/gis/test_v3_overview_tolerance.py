"""ft-v3 overview tiers spend no bytes below half a screen pixel; the native tier is unchanged."""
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
    import numpy as np
    import rasterio
    from pyproj import Transformer
    from rasterio.transform import from_origin
    from shapely import get_num_geometries, hausdorff_distance, transform as transform_geometry
    from shapely.geometry import shape

    tool, view = tracer
    size, left, top = 260, 430_000, 4_367_000
    rows, cols = np.indices((size, size), dtype=float)
    to_ll = Transformer.from_crs('EPSG:32610', 'EPSG:4326', always_xy=True)
    to_xy = Transformer.from_crs('EPSG:4326', 'EPSG:32610', always_xy=True)
    lons, lats = to_ll.transform(left + (cols + 0.5) * CELL, top - (rows + 0.5) * CELL)
    west = lons[130, 100]
    region = {'id': 'boundary', 'bounds': (west, lats[220, 100], lons[130, 200], lats[15, 100])}
    # The 60 ft line makes a shallow excursion inside the west edge. A shortcut can stay
    # within half a pixel before clipping yet replace the entire visible arc with water outside.
    offset = 16 * np.exp(-((rows - 120) / 29)**2) - 7
    elevation = -(60 + ((lons - west) * 86_000 - offset) * 0.05) / tool.dc.FEET_PER_M
    path = tmp_path / 'boundary.tif'
    with rasterio.open(path, 'w', driver='GTiff', crs='EPSG:32610', transform=from_origin(left, top, CELL, CELL),
                       count=1, width=size, height=size, dtype='float64') as ds:
        ds.write(elevation, 1)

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
    assert doc['provenance']['line_tolerance'] == {'native_m': tool.CONTOUR_TOLERANCE_M,
                                                    'note': tool.OVERVIEW_TOLERANCE_NOTE}
