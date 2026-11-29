"""Seams in the survey detail: hair-thin "no survey" polygons the zone stage leaves where surveyed areas meet.

South Big Sur (0.02 m) and Point Arguello (0.002 m) have only these, so their key showed a "no survey" chip and the
release carried a gap companion for an area that does not exist. ``detail_document`` leaves out a no-survey polygon
only as a seam: shapely shows no 10 cm disc fits in it AND it lies within 5 cm of the detail's surveyed areas.

Believable bugs: a compact real gap (2 m x 1.5 m), a real gap joined to a seam, or a narrow gap away from the surveyed
footprints (9 cm x 1 km) dropped by a width test alone; a MultiPolygon losing its real parts with its seams; a seam
bordered by survey on only part of its length dropped; a region with only seams still shipping a gap companion.
"""
import json
import math

import pytest

pytest.importorskip('shapely')

from skippercast.relief import receipts, survey_delivery as sd  # noqa: E402
from tests.unit.test_survey_detail import (  # noqa: E402
    CATALOG_A, REGION, detail_of, none_feature, run, upstream, zone_doc)

# Away from the unit fixtures' SQUARE, which would count as survey everywhere near it.
LON0, LAT0 = -122.0, 36.0
KX, KY = 111320.0 * math.cos(math.radians(LAT0)), 110540.0


def rect(x, y, east_m, north_m):
    """One polygon (outer ring) from (x, y) metres east/north of the base, ``east_m`` by ``north_m``."""
    w, s, e, n = LON0 + x / KX, LAT0 + y / KY, LON0 + (x + east_m) / KX, LAT0 + (y + north_m) / KY
    return [[[w, s], [e, s], [e, n], [w, n], [w, s]]]


def surveyed(*polygons, source='grid-a'):
    return {'type': 'Feature', 'geometry': {'type': 'MultiPolygon', 'coordinates': list(polygons)},
            'properties': {'tier': 'estimated', 'sources': [source], 'date': None, 'grid_m': 4.0, 'source': source}}


def polygon(coordinates):
    return none_feature({'type': 'Polygon', 'coordinates': coordinates})


# Three surveyed bands 1000 m long, 100 m deep, with a 0.02 m seam between A and B and a 0.08 m seam between B and C.
A, SEAM_AB = rect(0, 0, 1000, 100), rect(0, 100, 1000, 0.02)
B, SEAM_BC = rect(0, 100.02, 1000, 100), rect(0, 200.02, 1000, 0.08)
C = rect(0, 200.10, 1000, 100)
FOOTPRINTS = surveyed(A, B, C)


def detail(*features):
    return json.loads(sd.detail_document(json.dumps(zone_doc(*features)).encode(), REGION, CATALOG_A))


def none_geometries(out):
    return [f['geometry'] for f in out['features'] if f['properties']['tier'] == 'none']


def test_seams_between_surveyed_areas_are_left_out_and_real_parts_kept():
    real_square = rect(0, 1000, 100, 100)  # 700 m north of the survey: a real gap
    out = detail(FOOTPRINTS, polygon(SEAM_AB),
                 none_feature({'type': 'MultiPolygon', 'coordinates': [SEAM_BC, real_square]}))
    assert none_geometries(out) == [{'type': 'MultiPolygon', 'coordinates': [real_square]}]
    assert out['features'][0] == FOOTPRINTS


def test_narrow_gaps_without_seam_evidence_stay_visible():
    # The checker's probe at 16daef29: a valid ~9 cm x 1 km gap away from the survey was dropped. Also kept: a 0.02 m
    # strip away from the survey, and a 0.02 m strip bordered by survey on only half its length.
    far_wide = rect(0, 2000, 1000, 0.09)
    far_thin = rect(0, 3000, 1000, 0.02)
    half_bordered = rect(500, 300.10, 1000, 0.02)  # along C's north edge for 500 m, then past its end
    out = detail(FOOTPRINTS, polygon(far_wide), polygon(far_thin), polygon(half_bordered))
    assert none_geometries(out) == [{'type': 'Polygon', 'coordinates': c} for c in (far_wide, far_thin, half_bordered)]


def test_a_compact_gap_and_a_gap_joined_to_a_seam_are_kept():
    # The first version dropped a 2 m x 1.5 m rectangle (2 x area / perimeter = 0.857 m), here inside the survey's
    # 5 cm reach on one side (it touches A's south edge).
    compact = rect(10, -1.5, 2, 1.5)
    # A 0.3 m square at the end of the A/B seam, joined to it (one polygon): a 10 cm disc fits, so the whole polygon stays.
    x0, y0 = -0.3, 100 - 0.14
    w, s = LON0 + x0 / KX, LAT0 + y0 / KY
    joined = [[[w, s], [LON0, s], [LON0, LAT0 + 100 / KY], [LON0 + 1000 / KX, LAT0 + 100 / KY],
               [LON0 + 1000 / KX, LAT0 + 100.02 / KY], [LON0, LAT0 + 100.02 / KY], [LON0, LAT0 + (y0 + 0.3) / KY],
               [w, LAT0 + (y0 + 0.3) / KY], [w, s]]]
    out = detail(FOOTPRINTS, polygon(compact), polygon(joined))
    assert none_geometries(out) == [{'type': 'Polygon', 'coordinates': c} for c in (compact, joined)]


def test_zero_area_ring_on_a_surveyed_edge_is_left_out_and_one_away_is_kept():
    on_edge = [[[LON0, LAT0], [LON0 + 100 / KX, LAT0], [LON0 + 200 / KX, LAT0], [LON0, LAT0]]]
    away = [[[LON0, LAT0 + 5000 / KY], [LON0 + 100 / KX, LAT0 + 5000 / KY], [LON0 + 200 / KX, LAT0 + 5000 / KY],
             [LON0, LAT0 + 5000 / KY]]]
    out = detail(FOOTPRINTS, polygon(on_edge), polygon(away))
    assert none_geometries(out) == [{'type': 'Polygon', 'coordinates': away}]


def test_region_whose_only_no_survey_area_is_seams_ships_no_gap(tmp_path, capsys):
    # South Big Sur / Point Arguello: no real unsurveyed area, so no tier-none in the detail and survey_gap holds.
    region = receipts.Region(tmp_path, REGION)
    seams = none_feature({'type': 'MultiPolygon', 'coordinates': [SEAM_AB, SEAM_BC]})
    upstream(region, zone_doc(surveyed(A, B), seams, surveyed(C, source='grid-b')))
    assert run(region, 'survey_detail', '--scope', 'public') == 0
    _, raw = detail_of(region)
    assert [f['properties']['tier'] for f in json.loads(raw)['features']] == ['estimated', 'estimated']
    with pytest.raises(ValueError, match='no tier-none area'):
        sd.gap_document(raw)
    assert run(region, 'survey_gap', '--scope', 'public') != 0
    assert not (region.dir / sd.GAP_DECODED_PATH).exists()
    capsys.readouterr()
