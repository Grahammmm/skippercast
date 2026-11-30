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
        native = lambda stop, cell, bounds: (min(cell, tool.CONTOUR_TOLERANCE_M),)  # noqa: E731 - the previous rule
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
            # A traced end stays put; an end cut by the region clip may only slide along the clip edge.
            for i in (0, -1):
                assert Point(line_old.coords[i]).distance(Point(line_new.coords[i])) <= first + 0.1, new['id']
        vertices[p['tier']][0] += sum(map(len, old['geometry']['coordinates']))
        vertices[p['tier']][1] += sum(map(len, new['geometry']['coordinates']))
    # The ~4 m wiggle is below half a pixel in both overview tiers: most of its vertices go.
    assert vertices['z8'][1] * 4 < vertices['z8'][0], vertices
    assert vertices['z11'][1] * 2 < vertices['z11'][0], vertices


def test_collection_records_the_line_tolerance(tracer):
    tool, view = tracer
    doc = tool.v3_collection({'id': 'wiggle', 'bounds': [-123.9, 39.3, -123.7, 39.6]}, view, [], [], [])
    assert doc['provenance']['line_tolerance'] == {'native_m': tool.CONTOUR_TOLERANCE_M,
                                                    'note': tool.OVERVIEW_TOLERANCE_NOTE}
