"""G45: the ft-v3 shoal guard must give the same verdict in every frame the line is drawn in (Fable, 2026-11-30).

A shortcut is a straight segment in the raster (UTM) frame. Its lon/lat image and its Web Mercator image are DIFFERENT
straight segments between the transformed ends; they bow apart by about L^2/(8R) (0.8 mm at 200 m, 0.3 m at 4 km).
An exact-hit-only raster guard with a lon/lat side check misses centres 0.1–0.5 mm off a 200 m chord: the raster
side changes while the geographic side stays unchanged. This affects both rings and open lines.

GENERATED matrix: shapes (ring, open line) x 4 California positions (both UTM zones, zone edge) x 3 chord lengths x
4 orientations x 17 offsets of the shallow centre from the chord (both sides, 0 .. 0.5 m).
Oracle (independent of the guard): the region swept by the shortcut is the triangle A-D-B (A, B chord ends, D the
dropped vertex); the side changes in frame F iff triangle_F covers the centre_F.
  SAFETY   accepted -> the centre changes side in NO frame (raster, lon/lat, Web Mercator) and is not on the chord.
  LIVENESS a centre farther than 2x the band on the unchanged side is accepted (the band is not a blanket veto).
  BOUND    measured raster-vs-lon/lat and raster-vs-Web-Mercator chord separation <= 2 x L^2/(8R) for every chord.
"""
import itertools
import math

import numpy as np
import pytest

from skippercast.relief import contours

R = 40_075_016.686 / (2 * math.pi)
POSITIONS = [  # (crs, easting, northing) - centre of the shallow cell
    ('EPSG:32610', 429622.0, 4366978.0),   # Fort Bragg (checker case)
    ('EPSG:32610', 410000.0, 4640000.0),   # Crescent City, lat ~41.9
    ('EPSG:32610', 720000.0, 4100000.0),   # zone 10 east edge, lat ~37
    ('EPSG:32611', 380000.0, 3620000.0),   # San Diego, zone 11
]
LENGTHS = (200.0, 1000.0, 4000.0)
ANGLES = (0.0, 37.0, 90.0, 145.0)
OFFSETS = (0.0,) + tuple(s * d for d in (1e-4, 5e-4, 1e-3, 2e-3, 5e-3, 0.02, 0.1, 0.5) for s in (1, -1))
SHAPES = ('ring', 'open')


@pytest.fixture(scope='module')
def tool():
    return contours.producer()


def band(length):
    return 1e-3 + length ** 2 / (2 * R)


def case(shape, crs, cx, cy, length, angle, delta):
    """Original line through A=(-L/2, delta), D=(0, -1), B=(L/2, delta) (rotated); the 2 m DP shortcut drops D."""
    from shapely.geometry import LineString
    t = math.radians(angle)
    rot = lambda u, v: (cx + u * math.cos(t) - v * math.sin(t), cy + u * math.sin(t) + v * math.cos(t))  # noqa: E731
    a, d, b = rot(-length / 2, delta), rot(0.0, -1.0), rot(length / 2, delta)
    if shape == 'ring':
        top_b, top_a = rot(length / 2, 30.0), rot(-length / 2, 30.0)
        original = LineString([a, d, b, top_b, top_a, a])
    else:
        original = LineString([a, d, b])
    short = original.simplify(2.0)
    assert len(short.coords) == len(original.coords) - 1, 'fixture: DP must drop exactly D'
    return original, short, (a, d, b)


def frames(crs):
    from pyproj import Transformer
    ll = Transformer.from_crs(crs, 'EPSG:4326', always_xy=True)
    wm = Transformer.from_crs(crs, 'EPSG:3857', always_xy=True)
    return {'raster': lambda x, y: (x, y), 'lonlat': ll.transform, 'webmerc': wm.transform}, ll


def grid(cx, cy):
    from rasterio.transform import Affine
    tf = Affine(4, 0, cx - 31 * 4 - 2, 0, -4, cy + 31 * 4 + 2)   # cell (31, 31) centre == (cx, cy)
    depth = np.full((63, 63), 12.0)
    depth[31, 31] = 9.0
    return tf, np.ones((63, 63), dtype=bool), depth


def side_changed(frame, tri, p):
    from shapely.geometry import Point, Polygon
    pts = [frame(*q) for q in tri]
    return Polygon(pts).buffer(0).covers(Point(*frame(*p)))


def run_matrix(tool):
    rows = []
    for shape, (crs, cx, cy), length, angle, delta in itertools.product(SHAPES, POSITIONS, LENGTHS, ANGLES, OFFSETS):
        fr, ll = frames(crs)
        tf, unknown, depth = grid(cx, cy)
        original, short, tri = case(shape, crs, cx, cy, length, angle, delta)
        accepted = tool._v3_shoal_safe(original, short, unknown, depth, 10, tf, ll) is short
        changed = {name: side_changed(f, tri, (cx, cy)) for name, f in fr.items()}
        rows.append(dict(shape=shape, crs=crs, cx=cx, length=length, angle=angle, delta=delta,
                         accepted=accepted, changed=changed))
    return rows


@pytest.fixture(scope='module')
def matrix(tool):
    return run_matrix(tool)


def test_safety_no_frame_changes_side(matrix):
    bad = [r for r in matrix if r['accepted'] and any(r['changed'].values())]
    print(f"G45 SAFETY cells={len(matrix)} accepted={sum(r['accepted'] for r in matrix)} violations={len(bad)}"
          f" ring={sum(r['shape'] == 'ring' for r in bad)} open={sum(r['shape'] == 'open' for r in bad)}"
          f" raster_only={sum(r['changed']['raster'] and not r['changed']['lonlat'] for r in bad)}"
          f" lonlat_or_webmerc_only={sum(not r['changed']['raster'] for r in bad)}")
    for r in bad[:8]:
        print('  VIOLATION', r)
    assert not bad


def test_exact_hit_refused(matrix):
    hits = [r for r in matrix if r['delta'] == 0.0]
    assert hits and not any(r['accepted'] for r in hits)


def test_liveness_far_unchanged_side_accepted(matrix):
    far = [r for r in matrix if r['delta'] < 0 and -r['delta'] > 2 * band(r['length'])]
    refused = [r for r in far if not r['accepted']]
    print(f'G45 LIVENESS far_cells={len(far)} refused={len(refused)}')
    assert far and not refused


def test_far_changed_side_refused(matrix):
    far = [r for r in matrix if r['delta'] > 2 * band(r['length'])]
    assert far and not any(r['accepted'] for r in far)


def test_band_bound_covers_frame_separation():
    """Measured chord separation between frames stays <= 2 x L^2/(8R) (the band keeps 4 x L^2/(8R) + 1 mm)."""
    from pyproj import Transformer
    worst = 0.0
    for (crs, cx, cy), length, angle in itertools.product(POSITIONS, (200.0, 1000.0, 4000.0, 20000.0), ANGLES):
        t = math.radians(angle)
        a = np.array([cx - length / 2 * math.cos(t), cy - length / 2 * math.sin(t)])
        b = np.array([cx + length / 2 * math.cos(t), cy + length / 2 * math.sin(t)])
        for target in ('EPSG:4326', 'EPSG:3857'):
            fwd = Transformer.from_crs(crs, target, always_xy=True)
            inv = Transformer.from_crs(target, crs, always_xy=True)
            fa, fb = np.array(fwd.transform(*a)), np.array(fwd.transform(*b))
            s = np.linspace(0, 1, 41)[:, None]
            back = np.column_stack(inv.transform(*(fa + s * (fb - fa)).T))
            u = (b - a) / np.linalg.norm(b - a)
            sep = np.abs((back - a) @ np.array([-u[1], u[0]])).max()
            worst = max(worst, sep / (length ** 2 / (8 * R)))
    print(f'G45 BOUND worst_separation_ratio={worst:.3f} (limit 2.0)')
    assert worst <= 2.0
