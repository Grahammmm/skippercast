"""Fish Brain FB06 habitat builder (scripts/advisor/build-fish-brain-habitat.py; specs 014 FB06, AGE-2296).

The builder reads held CoNED tiles, so these tests drive its footprint logic with synthetic arrays: a place outside a
footprint reads "not measured here" with no value, "possible rocky structure" needs a reviewed window plus the edge and
depth masks, and the foreshore slope ignores reefs or stacks further out. The stretch cut must match the FB04 spots
builder exactly (same ids, vertex counts and lengths). Offline; needs numpy and scipy (survey stack).
"""
import importlib.util
import json

import pytest

from tests._support import ROOT

pytestmark = pytest.mark.gis
np = pytest.importorskip('numpy')
pytest.importorskip('scipy')

spec = importlib.util.spec_from_file_location('fb_habitat', ROOT / 'scripts/advisor/build-fish-brain-habitat.py')
hab = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hab)


def test_stretch_cut_matches_the_spots_builder():
    spots = json.loads((ROOT / hab.SPOTS).read_text())
    features = [f for p in (hab.SHORE_HABITAT, hab.PUBLIC_SHORE) for f in json.loads((ROOT / p).read_text())['features']]
    geometry = hab.shore_geometry({'features': features})
    shore = spots['shore']
    assert sorted(geometry) == sorted({s['piece_of']['id'] if s.get('piece_of') else s['id'] for s in shore})
    for s in shore:
        g = hab.stretch_geometry(geometry, s)
        assert len(g['points']) == s['vertices'], s['id']
        assert hab.round_half_up(g['length']) == s['length_m'], s['id']
    # Wave 2 (i2): the pieces of a cut stretch run from its first vertex to its last, neighbours sharing the cut vertex.
    pieces = {}
    for s in shore:
        if s.get('piece_of'):
            pieces.setdefault(s['piece_of']['id'], []).append(s['piece_of']['vertices'])
    assert pieces
    for sid, spans in pieces.items():
        assert spans[0][0] == 0 and spans[-1][1] == len(geometry[sid]['points']) - 1, sid
        assert all(a[1] == b[0] for a, b in zip(spans, spans[1:])), sid
        assert sid not in {s['id'] for s in shore}, sid


def profile(slope, n=301, centre=150, z_centre=1.0):
    """Elevation landward -> seaward with the given tan(beta), z_centre at the centre index."""
    return z_centre - slope * (np.arange(n) - centre)


def test_foreshore_slope_reads_the_measured_band():
    assert hab.foreshore_slope(profile(0.02), 150) == pytest.approx(0.02, rel=1e-6)
    assert hab.foreshore_slope(profile(0.1), 150) == pytest.approx(0.1, rel=1e-6)


def test_foreshore_slope_ignores_a_stack_further_out_and_rejects_gaps():
    p = profile(0.02)
    p[260:265] = 4.0                                  # a sea stack seaward of the 0 m crossing
    assert hab.foreshore_slope(p, 150) == pytest.approx(0.02, rel=1e-6)
    gap = profile(0.02)
    gap[170] = np.nan                                 # no data between +2 m and 0 m
    assert hab.foreshore_slope(gap, 150) is None
    hole = profile(0.02)
    hole[150] = np.nan                                # no data at the shoreline vertex
    assert hab.foreshore_slope(hole, 150) is None
    assert hab.foreshore_slope(np.full(301, 5.0), 150) is None      # never reaches 0 m: not a slope
    assert hab.foreshore_slope(profile(0.005, n=1001, centre=500), 500) is None   # 400 m run: over the 200 m cap


def test_slope_record_needs_80_percent_of_transects():
    covered = hab.slope_record([0.02] * 8 + [None] * 2, 10)
    assert covered['footprint'] == 'covered' and covered['value']['tan_beta_p50'] == 0.02
    assert covered['value']['grade'] == 'gentle' and covered['text'].startswith('Measured here: ')
    short = hab.slope_record([0.02] * 7 + [None] * 3, 10)
    assert short['footprint'] == 'partial' and short['value'] is None
    assert short['text'].startswith('Not measured here: ')
    none = hab.slope_record([None] * 5, 5)
    assert none['footprint'] == 'not-measured' and none['value'] is None


def test_depth_record_covered_and_partial():
    z = np.full((200, 200), -20.0)
    rec = hab.depth_record(z, 100)
    assert rec['footprint'] == 'covered' and rec['value']['depth_m_p5_p50_p95'] == [20.0, 20.0, 20.0]
    z[:, :110] = np.nan
    rec = hab.depth_record(z, 100)
    assert rec['footprint'] == 'partial' and rec['value'] is None and rec['text'].startswith('Not measured here: ')
    assert hab.depth_record(np.full((50, 50), np.nan), 25)['footprint'] == 'not-measured'


WINDOW = {'id': 'w', 'name': 'Test', 'reviewed': '2026-12-07', 'x': 0.0, 'y': 0.0}


def test_inside_window_needs_the_whole_circle():
    assert hab.inside_window(0, 0, 600, [WINDOW]) is WINDOW
    assert hab.inside_window(1000, 0, 600, [WINDOW]) is WINDOW
    assert hab.inside_window(1001, 0, 600, [WINDOW]) is None        # circle crosses the window edge
    assert hab.inside_window(5000, 5000, 600, [WINDOW]) is None


def rough_floor(n, depth, amplitude, seed=7):
    rng = np.random.default_rng(seed)
    z = np.full((n, n), -float(depth))
    for _ in range(n * n // 600):                     # blocky relief: patches several metres high
        y, x = rng.integers(0, n - 20, 2)
        z[y:y + 20, x:x + 20] += amplitude
    return z


def test_structure_outside_a_window_is_not_measured():
    rec = hab.structure_record(rough_floor(200, 30, 3), 90, None)
    assert rec['footprint'] == 'not-measured' and rec['value'] is None and rec['window'] is None
    assert 'rocky' not in rec['text'] and rec['text'].startswith('Not measured here: ')


def test_structure_inside_a_window_after_masks():
    rough = hab.structure_record(rough_floor(200, 30, 3), 90, WINDOW)
    assert rough['footprint'] == 'covered' and rough['value']['class'] == 'possible rocky structure'
    smooth = hab.structure_record(np.full((200, 200), -30.0), 90, WINDOW)
    assert smooth['footprint'] == 'covered' and smooth['value']['class'] == 'little rough relief'
    shallow = hab.structure_record(rough_floor(200, 3, 1), 90, WINDOW)      # above the 6 m band edge
    assert shallow['footprint'] == 'partial' and shallow['value'] is None and 'rocky' not in shallow['text']
    near_land = rough_floor(200, 30, 3)
    near_land[:, :80] = np.nan                                              # land / no data: 30 m edge mask
    rec = hab.structure_record(near_land, 90, WINDOW)
    assert rec['footprint'] == 'partial' and rec['value'] is None


def test_committed_index_never_fills_outside_a_footprint():
    idx = json.loads((ROOT / hab.OUT).read_text())
    for pid, place in idx['places'].items():
        for r in place['records']:
            if r['footprint'] != 'covered':
                assert r['value'] is None and r['text'].startswith('Not measured here: '), (pid, r['layer'])
            if r['layer'] == 'structure' and r['footprint'] == 'covered':
                assert r['window'] in {w['id'] for w in idx['sources']['windows']}, pid
