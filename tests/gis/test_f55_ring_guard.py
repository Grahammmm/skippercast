"""F55: simplify closed contours without crossing unknown-support shoals.

Polygonizing two closed rings also yields their common interior. Treating
that interior as moved area wrongly vetoes both ordinary and deep-side
shortcuts around an enclosed shoal. The tests also protect against the
opposite bug: accepting a shortcut that really crosses shallow water.
"""

import numpy as np
import pytest

CRS = 'EPSG:32610'
X0, Y0, H, W = 850000.0, 3920200.0, 120, 120
CX, CY = X0 + 60.0, Y0 - 60.0          # ring centre (projected metres)
R, WOBBLE, SHOAL_R = 20.0, 1.5, 14.0   # ring radius, radial wobble amplitude, radius of the shallow patch inside


@pytest.fixture
def tool():
    from skippercast.relief import contours

    return contours.producer()


def _setup(shoal_radius=SHOAL_R, extra_shallow=()):
    from pyproj import Transformer
    from rasterio.transform import Affine
    from shapely.geometry import LineString

    tf = Affine(1, 0, X0, 0, -1, Y0)
    cx = X0 + np.arange(W) + 0.5
    cy = Y0 - np.arange(H) - 0.5
    rr = np.hypot(cx[None, :] - CX, cy[:, None] - CY)
    depth = np.where(rr < shoal_radius, 30.0, 90.0)        # shallow patch inside the ring, deep water outside
    for col, row in extra_shallow:
        depth[row, col] = 30.0
    unknown = np.ones((H, W), dtype=bool)                   # all estimated support (the Fort Bragg case)
    t = np.linspace(0, 2 * np.pi, 241)[:-1]
    rad = R + WOBBLE * np.sin(12 * t)                       # a wobbly ring: the wobble is below a 3 m tolerance
    pts = np.column_stack([CX + rad * np.cos(t), CY + rad * np.sin(t)])
    ring = LineString(np.vstack([pts, pts[:1]]))
    lonlat = Transformer.from_crs(CRS, 'EPSG:4326', always_xy=True)
    return tf, depth, unknown, ring, lonlat


def _changed_side(original, short, depth, tf):
    """Shallow cell centres whose side changes: the symmetric difference of the two ring interiors (the invariant)."""
    from shapely import intersects_xy
    from shapely.geometry import Polygon

    rr, cc = np.nonzero(depth < 60)
    x, y = tf @ (cc + 0.5, rr + 0.5)
    moved = Polygon(original.coords).symmetric_difference(Polygon(short.coords))
    return int(intersects_xy(moved, np.asarray(x), np.asarray(y)).sum())


def test_ring_around_unknown_shoal_plain_shortcut_is_accepted(tool):
    tf, depth, unknown, ring, lonlat = _setup()
    short = ring.simplify(3.0)
    assert short.is_closed and 4 <= len(short.coords) < len(ring.coords) / 3
    assert _changed_side(ring, short, depth, tf) == 0          # no shallow cell changes side
    assert (depth < 60).sum() > 100                              # ... although the ring is full of them
    assert tool._v3_shoal_safe(ring, short, unknown, depth, 60, tf, lonlat) is short   # RED on main / #3964


def test_ring_around_unknown_shoal_deep_side_shortcut_is_accepted(tool):
    tf, depth, unknown, ring, lonlat = _setup()
    coords = np.asarray(ring.coords)
    deep = tool._v3_deep_side_simplify(ring, coords, [(0, len(coords))], 3.0, unknown, depth, 60, tf)
    assert deep is not ring and deep.is_closed and len(deep.coords) < len(coords) / 3
    assert _changed_side(ring, deep, depth, tf) == 0
    assert tool._v3_shoal_safe(ring, deep, unknown, depth, 60, tf, lonlat) is deep     # RED on #3964


def test_ring_shortcut_that_moves_a_shallow_cell_is_still_vetoed(tool):
    # Negative control: a raw shallow cell whose centre lies in the area the 3 m shortcut moves across the ring.
    from shapely import intersects_xy
    from shapely.geometry import Polygon

    tf, depth, unknown, ring, lonlat = _setup()
    short = ring.simplify(3.0)
    moved = Polygon(ring.coords).symmetric_difference(Polygon(short.coords))
    rr, cc = np.nonzero(np.ones_like(depth, dtype=bool))
    x, y = (np.asarray(v) for v in tf @ (cc + 0.5, rr + 0.5))
    inside = np.flatnonzero(intersects_xy(moved, x, y))
    assert inside.size >= 1
    depth = depth.copy()
    depth[rr[inside[0]], cc[inside[0]]] = 30.0
    assert _changed_side(ring, short, depth, tf) >= 1
    assert tool._v3_shoal_safe(ring, short, unknown, depth, 60, tf, lonlat) is ring    # GREEN everywhere


def test_open_line_behaviour_unchanged(tool):
    # The #3964 meander: plain shortcut refused, deep-side one accepted (must stay true after the ring fix).
    from pyproj import Transformer
    from rasterio.transform import Affine
    from shapely.geometry import LineString

    tf = Affine(1, 0, X0, 0, -1, Y0)
    h, w = 200, 400
    cx = X0 + np.arange(w) + 0.5
    cy = Y0 - np.arange(h) - 0.5
    shore = lambda x: Y0 - 100 + 12 * np.sin((x - X0) / 40)  # noqa: E731
    depth = np.where(cy[:, None] > shore(cx)[None, :], 30.0, 90.0)
    unknown = np.ones((h, w), dtype=bool)
    xs = X0 + 0.25 + np.arange(0, w - 1, 1.0)
    line = LineString(np.column_stack([xs, shore(xs)]))
    lonlat = Transformer.from_crs(CRS, 'EPSG:4326', always_xy=True)
    plain = line.simplify(15.0)
    assert tool._v3_shoal_safe(line, plain, unknown, depth, 60, tf, lonlat) is line
    coords = np.asarray(line.coords)
    deep = tool._v3_deep_side_simplify(line, coords, [(0, len(coords))], 15.0, unknown, depth, 60, tf)
    assert tool._v3_shoal_safe(line, deep, unknown, depth, 60, tf, lonlat) is deep
