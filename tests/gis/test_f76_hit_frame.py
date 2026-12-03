"""F76: the ft-v3 shoal guard must test "the shortcut passes through a shallow centre" in the raster frame (Fable, 2026-11-29).

`_v3_shoal_safe` transforms the lines and the shallow unknown cell centres to lon/lat and only then asks whether the
shortcut hits a centre. Marching-squares vertices and cell centres share exact lattice coordinates (one coordinate of every
vertex is a centre coordinate), so a DP chord between two vertices on the same lattice line runs EXACTLY through every
centre on that line - a 5-vertex ring around one shallow cell always collapses to a triangle through its own shoal centre.
After the lon/lat transform the centre rounds about 1e-12 deg off the chord and lands, by rounding, inside the shortened
ring: the hit test and the symmetric-difference test both say "fine". On two real Fort Bragg tiles (F55-1 candidate
926c4020) 1,735 of 1,735 projected "side flips" were such exact hits, the lon/lat guard caught 0 of them, and the same
fail-open accepted 115 open-line shortcuts through a shallow centre at the native tier (a class that exists on main).

Run:  F76_TRACER_ROOT=<tree with scripts/> <venv>/bin/pytest -q test_f76_hit_frame.py
      RED (2 fail) on Sol's 926c4020 (and the ring case is moot/open case RED on main d5293df4),
      GREEN (4 pass) with scratch/fable/f76/hit_frame.diff applied.
"""
import os
from pathlib import Path

import numpy as np
import pytest

CRS = 'EPSG:32610'
X0, Y0, H, W = 429500.0, 4367100.0, 60, 60   # a window of the real tile 017f (4 m cells, UTM 10N)
CELL = 4.0


@pytest.fixture
def tool():
    root = os.environ.get('F76_TRACER_ROOT')
    if root:
        from importlib.util import module_from_spec, spec_from_file_location
        spec = spec_from_file_location('build_depth_contours', Path(root) / 'scripts/build_depth_contours.py')
        mod = module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    from skippercast.relief import contours
    return contours.producer()


def _grid():
    from pyproj import Transformer
    from rasterio.transform import Affine
    tf = Affine(CELL, 0, X0, 0, -CELL, Y0)
    depth = np.full((H, W), 12.0)                       # deep everywhere (level 10)
    unknown = np.ones((H, W), dtype=bool)
    lonlat = Transformer.from_crs(CRS, 'EPSG:4326', always_xy=True)
    return tf, depth, unknown, lonlat


def _centre(tf, col, row):
    return tf @ (col + 0.5, row + 0.5)


def test_diamond_ring_through_its_own_shoal_centre_is_refused(tool):
    """The real case (tile 017f, level 10): a 5-vertex ring around one shallow cell; the 3 m DP drops the bottom vertex and
    the new chord lies on the lattice row through the centre (distance 0.0 m in the raster frame)."""
    from shapely.geometry import LineString, Point
    tf, depth, unknown, lonlat = _grid()
    col, row = 18, 19
    depth[row, col] = 9.48
    cx, cy = _centre(tf, col, row)
    # marching-squares vertices on the four lattice lines through the centre (interpolated towards 12.0 neighbours)
    ring = LineString([(cx, cy + 1.44), (cx - 0.85, cy), (cx, cy - 0.21), (cx + 3.51, cy), (cx, cy + 1.44)])
    short = ring.simplify(3.0)
    assert len(short.coords) == 4 and short.is_closed                  # the bottom vertex went
    assert short.distance(Point(cx, cy)) == 0.0                        # the chord runs through the shoal centre
    assert tool._v3_shoal_safe(ring, short, unknown, depth, 10.0, tf, lonlat) is ring


def test_open_line_through_a_shallow_centre_is_refused(tool):
    """Same class on an OPEN line (exists on main): a shortcut chord along a lattice row through a shallow centre."""
    from shapely.geometry import LineString, Point
    tf, depth, unknown, lonlat = _grid()
    col, row = 30, 30
    depth[row, col] = 9.0
    cx, cy = _centre(tf, col, row)
    # a contour running left->right along the row above the centre, dipping below it at the shallow cell
    line = LineString([(cx - 12.0, cy), (cx - 8.0, cy), (cx - 4.0, cy), (cx - 2.0, cy - 1.0), (cx + 2.0, cy - 1.0), (cx + 4.0, cy), (cx + 8.0, cy), (cx + 12.0, cy)])
    short = LineString([(cx - 12.0, cy), (cx + 12.0, cy)])            # the 3 m DP result: one chord through the centre
    assert line.simplify(3.0).equals(short)
    assert short.distance(Point(cx, cy)) == 0.0
    assert tool._v3_shoal_safe(line, short, unknown, depth, 10.0, tf, lonlat) is line


def test_shortcut_keeping_the_centre_strictly_inside_is_accepted(tool):
    """Negative control: a ring shortcut that leaves the shoal centre strictly inside stays accepted (the F55 ring rule)."""
    from shapely.geometry import LineString, Point
    tf, depth, unknown, lonlat = _grid()
    col, row = 18, 19
    depth[row, col] = 9.48
    cx, cy = _centre(tf, col, row)
    t = np.linspace(0, 2 * np.pi, 41)[:-1]
    rad = 2.0 + 0.3 * np.sin(8 * t)
    pts = np.column_stack([cx + rad * np.cos(t), cy + rad * np.sin(t)])
    ring = LineString(np.vstack([pts, pts[:1]]))
    short = ring.simplify(0.5)
    assert len(short.coords) < len(ring.coords) and short.is_closed
    assert short.distance(Point(cx, cy)) > 1.0
    assert tool._v3_shoal_safe(ring, short, unknown, depth, 10.0, tf, lonlat) is short


def test_shortcut_moving_the_centre_outside_is_refused(tool):
    """Negative control 2: a genuine crossing (centre strictly on the deep side of the shortcut) is refused in both frames."""
    from shapely.geometry import LineString, Point
    tf, depth, unknown, lonlat = _grid()
    col, row = 18, 19
    depth[row, col] = 9.48
    cx, cy = _centre(tf, col, row)
    ring = LineString([(cx, cy + 1.44), (cx - 0.85, cy), (cx, cy - 0.21), (cx + 3.51, cy), (cx, cy + 1.44)])
    short = LineString([(cx, cy + 1.44), (cx - 0.85, cy + 0.5), (cx + 3.51, cy + 0.5), (cx, cy + 1.44)])   # cuts above the centre
    assert short.distance(Point(cx, cy)) > 0.4
    assert tool._v3_shoal_safe(ring, short, unknown, depth, 10.0, tf, lonlat) is ring
