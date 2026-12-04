"""One-sided overview simplification on unknown-support water (ft-v3, slice 2 of the contour overview spec)."""
import numpy as np
import pytest

CRS = 'EPSG:32610'
X0, Y0, H, W = 850000.0, 3920200.0, 200, 400


@pytest.fixture
def tool():
    from skippercast.relief import contours

    return contours.producer()


def _shore(x):
    # A meandering contour: shallow water north of it (larger y), deep water south.
    return Y0 - 100 + 12 * np.sin((x - X0) / 40)


def _setup(tool):
    from pyproj import Transformer
    from rasterio.transform import Affine

    tf = Affine(1, 0, X0, 0, -1, Y0)
    cx = X0 + np.arange(W) + 0.5
    cy = Y0 - np.arange(H) - 0.5
    depth = np.where(cy[:, None] > _shore(cx)[None, :], 30.0, 90.0)
    unknown = np.ones((H, W), dtype=bool)
    xs = X0 + 0.25 + np.arange(0, W - 1, 1.0)
    line = tool.LineString(np.column_stack([xs, _shore(xs)]))
    lonlat = Transformer.from_crs(CRS, 'EPSG:4326', always_xy=True)
    return tf, depth, unknown, line, lonlat


def _cut_off_shallow(tool, original, short, depth, tf):
    """Shallow cell centres inside the area between the two lines (the shoal guard's own meaning, projected)."""
    from shapely import intersects_xy, unary_union
    from shapely.ops import polygonize

    rr, cc = np.nonzero(depth < 60)
    x, y = tf @ (cc + 0.5, rr + 0.5)
    x, y = np.asarray(x), np.asarray(y)
    if original.is_closed and short.is_closed:
        from shapely.geometry import Polygon

        a, b = Polygon(original.coords), Polygon(short.coords)
        if a.is_valid and b.is_valid:
            return int(intersects_xy(a.symmetric_difference(b), x, y).sum())
    return sum(int(intersects_xy(face, x, y).sum()) for face in polygonize(unary_union([original, short])))


def test_plain_shortcut_is_refused_but_deep_side_one_is_kept(tool):
    tf, depth, unknown, line, lonlat = _setup(tool)
    tolerance = 15.0
    plain = line.simplify(tolerance)
    assert _cut_off_shallow(tool, line, plain, depth, tf) > 0
    assert tool._v3_shoal_safe(line, plain, unknown, depth, 60, tf, lonlat) is line  # the guard refuses it

    coords = np.asarray(line.coords)
    deep = tool._v3_deep_side_simplify(line, coords, [(0, len(coords))], tolerance, unknown, depth, 60, tf)
    assert deep is not line
    assert len(deep.coords) * 4 < len(coords)  # far fewer vertices
    assert deep.coords[0] == line.coords[0] and deep.coords[-1] == line.coords[-1]
    kept = {tuple(c) for c in coords}
    assert all(tuple(c) in kept for c in deep.coords)  # only original vertices, never invented points
    assert line.hausdorff_distance(deep) <= tolerance + 1e-9
    assert _cut_off_shallow(tool, line, deep, depth, tf) == 0  # no shallow cell moved to the deep side
    assert tool._v3_shoal_safe(line, deep, unknown, depth, 60, tf, lonlat) is deep  # the unchanged guard accepts it


def test_edge_segments_and_runs_are_kept_verbatim(tool):
    tf, depth, unknown, line, _ = _setup(tool)
    coords = np.asarray(line.coords)
    runs = [(5, 150), (200, len(coords) - 3)]
    deep = tool._v3_deep_side_simplify(line, coords, runs, 15.0, unknown, depth, 60, tf)
    out = {tuple(c) for c in deep.coords}
    for i in [*range(0, 6), *range(149, 201), *range(len(coords) - 4, len(coords))]:
        assert tuple(coords[i]) in out
    assert tool._v3_deep_side_simplify(line, coords, [], 15.0, unknown, depth, 60, tf) is line


def test_isolated_unknown_shoal_is_never_cut_off(tool):
    tf, depth, unknown, line, lonlat = _setup(tool)
    depth = depth.copy()
    # A raw shallow cell a few metres on the deep side of each crest bay: a shortcut across the bay would move it
    # across the line, which the shoal guard forbids, so the simplifier must not take it either.
    for crest in (X0 + 20 * np.pi, X0 + 100 * np.pi):
        depth[int(Y0 - (_shore(crest) - 3)), int(crest - X0)] = 30.0
    coords = np.asarray(line.coords)
    deep = tool._v3_deep_side_simplify(line, coords, [(0, len(coords))], 15.0, unknown, depth, 60, tf)
    assert _cut_off_shallow(tool, line, deep, depth, tf) == 0
    assert tool._v3_shoal_safe(line, deep, unknown, depth, 60, tf, lonlat) is deep


def test_closed_ring_is_not_collapsed(tool):
    from shapely.geometry import LineString

    tf, depth, unknown, _, lonlat = _setup(tool)
    cx, cy = X0 + 200, Y0 - 100
    x = X0 + np.arange(W) + 0.5
    y = Y0 - np.arange(H) - 0.5
    depth = np.where(np.hypot(x[None, :] - cx, y[:, None] - cy) < 2, 30.0, 90.0)
    t = np.linspace(0, 2 * np.pi, 41)
    ring = LineString(np.column_stack([cx + 4 * np.cos(t), cy + 4 * np.sin(t)]))
    ring = LineString(list(ring.coords[:-1]) + [ring.coords[0]])
    coords = np.asarray(ring.coords)
    # At a tolerance larger than the entire ring, the enclosed shoal must still stay inside.
    deep = tool._v3_deep_side_simplify(ring, coords, [(0, len(coords))], 15.0, unknown, depth, 60, tf)
    assert deep.is_closed and 4 <= len(deep.coords) < len(ring.coords)
    assert _cut_off_shallow(tool, ring, deep, depth, tf) == 0
    assert tool._v3_shoal_safe(ring, deep, unknown, depth, 60, tf, lonlat) is deep
